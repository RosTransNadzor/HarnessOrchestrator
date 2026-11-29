import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubprocessHandle, SubprocessSpawnSpec, SubprocessOutputRead } from "@deepseek-ai/dsh-subprocess";
import { GitExecutor, type GitSubprocess } from "../executor.ts";
import { resolveConfig } from "../config.ts";
import { GitService, parseStatus, renderStatus, renderDiff, renderHistory } from "../service.ts";

// Test-only transport. Production never imports node:child_process from this file.
const nodeTransport: GitSubprocess =
{
    async resolveExecutable(command, _env, signal)
    {
        signal?.throwIfAborted();

        if (command !== "git")
            throw new Error("not found");

        return process.platform === "win32" ? "git.exe" : "git";
    },

    spawn(spec: SubprocessSpawnSpec): SubprocessHandle
    {
        const env = { ...process.env };
        for (const [k, v] of Object.entries(spec.env ?? {}))
        {
            if (v === undefined)
                delete env[k];
            else
                env[k] = v;
        }

        const child = spawn(
            spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env, windowsHide: true,
                shell: false,
                stdio: [typeof spec.stdio.stdin === "object" ? "pipe" : "ignore", "pipe", "pipe"]
            }
        );

        if (typeof spec.stdio.stdin === "object")
        {
            child.stdin!.on("error", () => {});
            child.stdin!.end(spec.stdio.stdin.data);
        }

        const reader = (stream: NodeJS.ReadableStream, max: number) =>
        {
            let data = Buffer.alloc(0), bytes = 0;
            stream.on("data", (chunk: Buffer) => {
                bytes += chunk.length;
                data = Buffer.concat([data, chunk]).subarray(-max);
            });
            return {
                readFrom(offset: number): SubprocessOutputRead
                {
                    const start = bytes - data.length;
                    return {
                        text: data.subarray(Math.max(0, offset - start)).toString("utf8"),
                        lossy: offset < start, nextOffset: bytes
                    };
                }
            };
        };
        const stdout = reader(
            child.stdout!,
            typeof spec.stdio.stdout === "object" ? spec.stdio.stdout.maxBytes : 65536
        );

        const stderr = reader(
            child.stderr!,
            typeof spec.stdio.stderr === "object" ? spec.stdio.stderr.maxBytes : 65536
        );

        const terminate = () => { child.kill(); };

        spec.signal?.addEventListener("abort", terminate, { once: true });
        if (spec.signal?.aborted) terminate();

        const done = new Promise<{exitCode: number | null; signal: NodeJS.Signals | null}>
        (
            (resolve, reject) => {
                child.once("error", reject);
                child.once("close", (exitCode, signal) =>
                {
                    spec.signal?.removeEventListener("abort", terminate);
                    resolve({ exitCode, signal });
                });
            }
        );
        return {
            stdin: undefined, stdout: undefined, stderr: undefined,
            control: undefined,
            collected: { stdout, stderr }, done, terminate,
            async waitForExit()
            {
                await done.catch(() => {});
                return true;
            }
        };
    }
};

// Real provider by default; the test-only Node transport is an explicit opt-in.
async function transport():
    Promise<{ provider: GitSubprocess; close: () => Promise<void> }>
{
    if (process.env.GIT_TEST_NODE_ADAPTER === "1")
        return { provider: nodeTransport, close: async () => {} };

    const { Context } = await import("@deepseek-ai/cordis");

    const { default: LocalSubprocessRuntime } = await import("@deepseek-ai/dsh-subprocess-local");

    const ctx = new Context();
    const fiber = await ctx.plugin(LocalSubprocessRuntime);

    return { provider: ctx.subprocess, close: async () => { await fiber.dispose(); } };
}

function git(cwd: string, ...args: string[]): string
{
    const env = Object.fromEntries(Object.entries(process.env)
        .filter(([key]) => !/^GIT_/i.test(key))
    );
    return execFileSync("git", args, {
        cwd, env: { ...env, GIT_TERMINAL_PROMPT: "0" },
        encoding: "utf8", windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
        }
    );
}
async function fixture(t: TestContext, init = true)
{
    const dir = await mkdtemp(join(tmpdir(), "harness-git-"));
    t.after(async () => { await rm(dir, { recursive: true, force: true }); });

    const { provider, close } = await transport();
    t.after(close);
    const config = resolveConfig();

    const executor = new GitExecutor(provider, config);
    const service = new GitService(executor, config);

    if (init)
    {
        git(dir, "init", "-b", "main", "--template=");
        git(dir, "config", "core.hooksPath", join(dir, ".git", "no-hooks"));
        git(dir, "config", "core.autocrlf", "false");
        git(dir, "config", "user.name", "Git Plugin Test");
        git(dir, "config", "user.email", "test@example.invalid");
        git(dir, "config", "commit.gpgsign", "false");
    }
    return { dir, service, executor };
}
async function initialCommit(dir: string)
{
    await writeFile(join(dir, "file.txt"), "original\n");
    git(dir, "add", "--", "file.txt");
    git(dir, "-c", "core.hooksPath=" + join(dir, ".git", "no-hooks"),
        "commit", "-m", "initial"
    );
}

test("executor runs real git and captures exit facts", async t =>
{
    const { dir, executor } = await fixture(t, false);
    const ok = await executor.execute(dir, ["--version"]);

    assert.equal(ok.exitCode, 0);
    assert.match(ok.stdout, /^git version /);
    const failure = await executor.execute(dir, ["not-a-real-command"]);

    assert.notEqual(failure.exitCode, 0);
    assert.ok(failure.stderr);
});

test("executor cancels before launch", async t =>
{
    const { dir, executor } = await fixture(t, false);
    const c = new AbortController();
    c.abort();

    await assert.rejects(
        executor.execute(dir, ["--version"], c.signal), { code: "GIT_ABORTED" }
    );
});

test("missing executable is distinguished from missing repo", async t =>
{
    const { dir } = await fixture(t, false);
    const { provider, close } = await transport();
    t.after(close);

    const config = resolveConfig({ executable: "harness-git-no-such-executable-xyz" });
    const service = new GitService(new GitExecutor(provider, config), config);

    assert.equal((await service.getState(dir)).available, false);
});

test("no repository is reported without initialization", async t =>
{
    const { dir, service } = await fixture(t, false);
    const state = await service.getState(dir);

    assert.equal(state.available, true);
    assert.equal(state.initialized, false);

    await assert.rejects(service.getBranches(dir), { code: "GIT_NOT_INITIALIZED" });
    await assert.rejects(readFile(join(dir, ".git", "HEAD")), { code: "ENOENT" });
});

test("unborn main branch is protected", async t =>
{
    const { dir, service } = await fixture(t);
    const s = await service.getState(dir);

    assert.equal(s.branch, "main");
    assert.equal(s.commit, null);
    assert.equal(s.protectedBranch, true);
    assert.equal(s.dirty, false);
});

test("clean, staged, unstaged and untracked files; index unchanged", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    const clean = await service.getState(dir);

    assert.equal(clean.dirty, false);
    assert.equal(clean.commit, git(dir, "rev-parse", "HEAD").trim());

    await writeFile(join(dir, "file.txt"), "staged\n");
    git(dir, "add", "--", "file.txt");
    await writeFile(join(dir, "file.txt"), "unstaged\n");
    await writeFile(join(dir, "a space.txt"), "new");

    const before = await readFile(join(dir, ".git", "index"));
    const result = await service.getStatus(dir);

    assert.deepEqual(result.state.changes, { staged: 1, unstaged: 1, untracked: 1, conflicted: 0 });
    assert.ok(result.files.some(f => f.path === "a space.txt"));
    assert.deepEqual(await readFile(join(dir, ".git", "index")), before);
});

test("rename and branches including remote tracking refs", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    git(dir, "branch", "feature/parser");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(dir, "mv", "file.txt", "renamed file.txt");

    const status = await service.getStatus(dir);
    assert.deepEqual(status.files[0], {
        path: "renamed file.txt", index: "R", worktree: ".",
        kind: "renamed", originalPath: "file.txt"
        }
    );

    const branches = await service.getBranches(dir);
    assert.deepEqual(branches.local, ["feature/parser", "main"]);
    assert.deepEqual(branches.remoteTracking, ["origin/main"]);
});

test("detached HEAD", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    git(dir, "switch", "--detach", "HEAD");
    const state = await service.getState(dir);

    assert.equal(state.detached, true);
    assert.equal(state.branch, null);
    assert.ok(state.commit);
});

test("parent repository outside selected workspace is denied", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    const nested = join(dir, "nested");
    await mkdir(nested);
    await assert.rejects(service.getState(nested), { code: "GIT_OUTSIDE_WORKSPACE" });
});

test("unused external filter config is accepted; tracked filter is refused", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "config", "filter.test.clean", "dangerous-command");

    assert.equal((await service.getState(dir)).dirty, false);

    await writeFile(join(dir, ".gitattributes"), "file.txt filter=test\n");
    await assert.rejects(service.getState(dir), { code: "GIT_UNSAFE_REPOSITORY" });
});
test("parse conflict records, and reject truncated output", () =>
{
    const hash = "a".repeat(40);
    const raw = `# branch.oid ${hash}\0# branch.head main\0u UU N... 100644 100644 100644 100644 ${hash} ${hash} ${hash} conflicted.txt\0`;

    assert.equal(parseStatus(raw, "/repo", ["main"]).state.changes.conflicted, 1);
    assert.throws(() => parseStatus(raw.slice(0, -1), "/repo", []),
    {
         code: "GIT_INVALID_OUTPUT"
    });
});

test("display cap yields valid JSON and full counters", () =>
{
    const raw = `# branch.oid (initial)\0# branch.head main\0${Array.from({ length: 200 }, (_, i) => `? file-${i}\0`).join("")}`;
    const parsed = parseStatus(raw, "/repo", ["main"]);
    const text = renderStatus(parsed, 1000);
    const rendered = JSON.parse(text);

    assert.equal(rendered.truncated, true);
    assert.equal(rendered.totalFiles, 200);
    assert.equal(rendered.state.changes.untracked, 200);
});

test("executor timeout forwards abort and awaits cleanup", async () =>
{
    // Controlled fake rather than waiting for an arbitrary Git command to hang.
    let terminated = false;
    let waited = false;
    const provider: GitSubprocess =
    {
        async resolveExecutable() { return "git"; },
        spawn(spec)
        {
            const done = new Promise<{ exitCode: null; signal: "SIGTERM" }>
            (resolve =>
            {
                const finish = () => {
                    terminated = true;
                    resolve({ exitCode: null, signal: "SIGTERM" });
                };

                if (spec.signal?.aborted) finish();
                else spec.signal?.addEventListener("abort", finish, { once: true });
            });

            return {
                stdin: undefined, stdout: undefined, stderr: undefined,
                control: undefined, collected: {}, done,
                terminate() { terminated = true; },
                async waitForExit()
                {
                    await done;
                    waited = true;
                    return true;
                }
            };
        }
    };
    const keepAlive = setTimeout(() => {}, 1000);
    try
    {
        const executor = new GitExecutor(provider, resolveConfig({ timeoutMs: 15 }));

        await assert.rejects(executor.execute(tmpdir(), ["status"]), { code: "GIT_TIMEOUT" });
        assert.equal(terminated, true);
        assert.equal(waited, true);
    }
    finally
    {
        clearTimeout(keepAlive);
    }
});

test("diff distinguishes staged, unstaged and HEAD changes", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    await writeFile(join(dir, "file.txt"), "staged\n");
    git(dir, "add", "--", "file.txt");
    await writeFile(join(dir, "file.txt"), "unstaged\n");
    await writeFile(join(dir, "untracked.txt"), "untracked\n");

    const before = await readFile(join(dir, ".git", "index"));
    const unstaged = await service.getDiff(dir);
    const staged = await service.getDiff(dir, { staged: true });
    const combined = await service.getDiff(dir, { base: "HEAD" });

    assert.match(unstaged, /-staged\r?\n\+unstaged/);
    assert.match(staged, /-original\r?\n\+staged/);
    assert.match(combined, /-original\r?\n\+unstaged/);
    assert.doesNotMatch(combined, /untracked.txt/);
    assert.deepEqual(await readFile(join(dir, ".git", "index")), before);
    assert.equal(await readFile(join(dir, "file.txt"), "utf8"), "unstaged\n");
});

test("diff compares branches, commits and merge base", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    const original = git(dir, "rev-parse", "HEAD").trim();

    git(dir, "switch", "-c", "feature");
    await writeFile(join(dir, "file.txt"), "feature\n");
    git(dir, "add", "--", "file.txt");
    git(dir, "-c", "core.hooksPath=" + join(dir, ".git", "no-hooks"), "commit", "-m", "feature");

    git(dir, "switch", "main");
    await writeFile(join(dir, "file.txt"), "main\n");
    git(dir, "add", "--", "file.txt");
    git(dir, "-c", "core.hooksPath=" + join(dir, ".git", "no-hooks"), "commit", "-m", "main");

    const direct = await service.getDiff(dir, { base: "main", target: "feature" });
    const common = await service.getDiff(dir, {
        base: "main",
        target: "feature",
        merge_base: true
    });
    const byHash = await service.getDiff(dir, { base: original, target: "feature" });

    assert.match(direct, /-main\r?\n\+feature/);
    assert.match(common, /-original\r?\n\+feature/);
    assert.equal(common, byHash);
    assert.equal((await service.getState(dir)).branch, "main");
    assert.equal((await service.getState(dir)).dirty, false);
});

test("diff supports literal paths and compact formats", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    await writeFile(join(dir, "file.txt"), "changed\n");
    await writeFile(join(dir, "with space.txt"), "added\n");
    git(dir, "add", "--", "with space.txt");

    const names = await service.getDiff(dir, { base: "HEAD", format: "name_status" });
    const stat = await service.getDiff(dir, { base: "HEAD", format: "stat" });
    const selected = await service.getDiff(dir, { base: "HEAD", path: "with space.txt" });
    const wildcard = await service.getDiff(dir, { base: "HEAD", path: "*.txt" });

    assert.match(names, /M\tfile.txt/);
    assert.match(names, /A\twith space.txt/);
    assert.match(stat, /2 files? changed/);
    assert.match(selected, /\+added/);
    assert.doesNotMatch(selected, /\+changed/);
    assert.equal(wildcard, "");
});

test("diff rejects incompatible arguments and option injection", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    const invalid = [
        { target: "HEAD" },
        { merge_base: true },
        { base: "HEAD", target: "HEAD", staged: true },
        { base: "--output=bad.txt" },
        { path: "../outside.txt" },
        { path: "C:\\outside.txt" },
        { path: ".git/config" }
    ];

    for (const args of invalid)
    {
        await assert.rejects(service.getDiff(dir, args), {
            code: "GIT_INVALID_ARGS"
        });
    }

    await assert.rejects(service.getDiff(dir, { base: "unknown-revision" }), {
        code: "GIT_REF_NOT_FOUND"
    });
});

test("diff handles missing repository and an unborn branch", async t =>
{
    const missing = await fixture(t, false);

    await assert.rejects(missing.service.getDiff(missing.dir), {
        code: "GIT_NOT_INITIALIZED"
    });

    const { dir, service } = await fixture(t);
    await writeFile(join(dir, "new.txt"), "first\n");
    git(dir, "add", "--", "new.txt");

    const staged = await service.getDiff(dir, { staged: true });

    assert.match(staged, /\+first/);
    assert.equal(await service.getDiff(dir), "");
});

test("diff disables external diff and textconv drivers", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    git(dir, "config", "diff.external", "harness-nonexistent-diff-command");
    git(dir, "config", "diff.test.textconv", "harness-nonexistent-textconv-command");
    await writeFile(join(dir, ".gitattributes"), "file.txt diff=test\n");
    await writeFile(join(dir, "file.txt"), "changed\n");

    const diff = await service.getDiff(dir);

    assert.match(diff, /\+changed/);
});

test("working-tree diff rejects configured filters and parent repository", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    git(dir, "config", "filter.test.clean", "harness-nonexistent-filter-command");
    await writeFile(join(dir, ".gitattributes"), "file.txt filter=test\n");
    await writeFile(join(dir, "file.txt"), "changed\n");

    await assert.rejects(service.getDiff(dir), {
        code: "GIT_UNSAFE_REPOSITORY"
    });

    const nested = join(dir, "nested");
    await mkdir(nested);

    await assert.rejects(service.getDiff(nested), {
        code: "GIT_OUTSIDE_WORKSPACE"
    });
});

test("diff rendering marks empty and truncated output", () =>
{
    const full = "diff --git a/file.txt b/file.txt\n";
    const long = full + "x".repeat(2000);
    const clipped = renderDiff(long, 1000);

    assert.equal(renderDiff(full, 1000), full);
    assert.match(renderDiff("", 1000), /No differences/);
    assert.equal(clipped.length, 1000);
    assert.match(clipped, /^diff --git/);
    assert.match(clipped, /\[Diff truncated\./);
});

test("history lists commits with revision, path and limit filters", async t =>
{
    const { dir, service, executor } = await fixture(t);
    await initialCommit(dir);

    const first = git(dir, "rev-parse", "HEAD").trim();

    await writeFile(join(dir, "file.txt"), "second\n");
    git(dir, "add", "--", "file.txt");
    git(dir, "-c", "core.hooksPath=" + join(dir, ".git", "no-hooks"), "commit", "-m", "second");

    await writeFile(join(dir, "other.txt"), "third\n");
    git(dir, "add", "--", "other.txt");
    git(dir, "-c", "core.hooksPath=" + join(dir, ".git", "no-hooks"), "commit", "-m", "third");

    const recent = await service.getHistory(dir, { limit: 2 });
    const earlier = await service.getHistory(dir, { ref: first });
    const selected = await service.getHistory(dir, { path: "file.txt" });
    const absent = await service.getHistory(dir, { path: "*.txt" });
    const cappedService = new GitService(executor, resolveConfig({ maxHistoryEntries: 1 }));
    const capped = await cappedService.getHistory(dir);

    assert.equal(recent.trimEnd().split("\n").length, 2);
    assert.match(recent, / third\r?\n[\s\S]* second\r?\n$/);
    assert.match(earlier, new RegExp(`^${first} .* initial`));
    assert.match(selected, / second\r?\n[\s\S]* initial\r?\n$/);
    assert.doesNotMatch(selected, / third/);
    assert.equal(absent, "No matching commits.");
    assert.equal(capped.trimEnd().split("\n").length, 1);
});

test("history reads commit metadata, patch and historical file without changing checkout", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    await writeFile(join(dir, "file.txt"), "updated\n");
    git(dir, "add", "--", "file.txt");
    git(dir, "-c", "core.hooksPath=" + join(dir, ".git", "no-hooks"), "commit", "-m", "update file");
    await writeFile(join(dir, "file.txt"), "uncommitted\n");

    const head = git(dir, "rev-parse", "HEAD").trim();
    const before = await readFile(join(dir, ".git", "index"));
    const commit = await service.getHistory(dir, { mode: "commit" });
    const old = await service.getHistory(dir, { mode: "file", ref: "HEAD~1", path: "file.txt" });
    const current = await service.getHistory(dir, { mode: "file", path: "file.txt" });

    assert.match(commit, new RegExp(`^commit ${head}`));
    assert.match(commit, /update file/);
    assert.match(commit, /-original\r?\n\+updated/);
    assert.equal(old, "original\n");
    assert.equal(current, "updated\n");
    assert.equal(await readFile(join(dir, "file.txt"), "utf8"), "uncommitted\n");
    assert.equal(git(dir, "rev-parse", "HEAD").trim(), head);
    assert.deepEqual(await readFile(join(dir, ".git", "index")), before);
});

test("history blame distinguishes committed and uncommitted lines and supports ranges", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    await writeFile(join(dir, "file.txt"), "original\nsecond\nthird\n");
    git(dir, "add", "--", "file.txt");
    git(dir, "-c", "core.hooksPath=" + join(dir, ".git", "no-hooks"), "commit", "-m", "add lines");

    const first = git(dir, "rev-parse", "HEAD~1").trim();
    const second = git(dir, "rev-parse", "HEAD").trim();

    await writeFile(join(dir, "file.txt"), "original\nchanged\nthird\n");

    const historical = await service.getHistory(dir, { mode: "blame", ref: "HEAD", path: "file.txt" });
    const working = await service.getHistory(dir, { mode: "blame", path: "file.txt" });
    const range = await service.getHistory(dir, {
        mode: "blame",
        ref: "HEAD",
        path: "file.txt",
        start_line: 2,
        end_line: 3
    });
    const tail = await service.getHistory(dir, { mode: "blame", ref: "HEAD", path: "file.txt", start_line: 3 });

    assert.match(historical, new RegExp(`^${first} .*original`, "m"));
    assert.match(historical, new RegExp(`^${second} .*second`, "m"));
    assert.match(working, /^0{40,64} .*changed/m);
    assert.equal(range.trimEnd().split("\n").length, 2);
    assert.doesNotMatch(range, /original/);
    assert.match(tail, /third/);
    assert.equal(tail.trimEnd().split("\n").length, 1);
});

test("history rejects incompatible parameters before spawning Git", async () =>
{
    const provider: GitSubprocess = {
        async resolveExecutable()
        {
            assert.fail("Unexpected executable resolution");
        },
        spawn()
        {
            assert.fail("Unexpected Git spawn");
        }
    };

    const config = resolveConfig({ maxHistoryEntries: 5 });
    const service = new GitService(new GitExecutor(provider, config), config);
    const invalid: Parameters<GitService["getHistory"]>[1][] = [
        { mode: "file" },
        { mode: "blame" },
        { mode: "commit", path: "file.txt" },
        { mode: "file", path: "file.txt", limit: 1 },
        { mode: "log", start_line: 1 },
        { mode: "blame", path: "file.txt", start_line: 4, end_line: 2 },
        { mode: "blame", path: "file.txt", start_line: 0 },
        { mode: "blame", path: "file.txt", end_line: 2.5 },
        { ref: "--output=bad.txt" },
        { mode: "file", path: "../outside.txt" },
        { mode: "file", path: ".git/config" },
        { limit: 6 }
    ];

    for (const args of invalid)
    {
        await assert.rejects(service.getHistory(tmpdir(), args), {
            code: "GIT_INVALID_ARGS"
        });
    }
});

test("history distinguishes missing repository, revision and file", async t =>
{
    const missing = await fixture(t, false);

    await assert.rejects(missing.service.getHistory(missing.dir), {
        code: "GIT_NOT_INITIALIZED"
    });

    const { dir, service } = await fixture(t);

    await assert.rejects(service.getHistory(dir), {
        code: "GIT_REF_NOT_FOUND"
    });

    await initialCommit(dir);

    await assert.rejects(service.getHistory(dir, { ref: "unknown-revision" }), {
        code: "GIT_REF_NOT_FOUND"
    });

    await assert.rejects(service.getHistory(dir, { mode: "file", path: "missing.txt" }), {
        code: "GIT_FILE_NOT_FOUND"
    });

    const nested = join(dir, "nested");
    await mkdir(nested);

    await assert.rejects(service.getHistory(nested), {
        code: "GIT_OUTSIDE_WORKSPACE"
    });
});

test("historical file supports spaces, empty text and rejects NUL bytes", async t =>
{
    const { dir, service } = await fixture(t);

    await writeFile(join(dir, "a space.txt"), "text\n");
    await writeFile(join(dir, "empty.txt"), "");
    await writeFile(join(dir, "binary.bin"), Buffer.from([0, 1, 2]));
    git(dir, "add", "--", "a space.txt", "empty.txt", "binary.bin");
    git(dir, "-c", "core.hooksPath=" + join(dir, ".git", "no-hooks"), "commit", "-m", "files");

    assert.equal(await service.getHistory(dir, { mode: "file", path: "a space.txt" }), "text\n");
    assert.equal(await service.getHistory(dir, { mode: "file", path: "empty.txt" }), "File is empty.");

    await assert.rejects(service.getHistory(dir, { mode: "file", path: "binary.bin" }), {
        code: "GIT_BINARY_FILE"
    });
});

test("history disables external diff, textconv and working-tree filters", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    await writeFile(join(dir, ".gitattributes"), "file.txt diff=test\n");
    await writeFile(join(dir, "file.txt"), "updated\n");
    git(dir, "add", "--", ".gitattributes", "file.txt");
    git(dir, "-c", "core.hooksPath=" + join(dir, ".git", "no-hooks"), "commit", "-m", "attributes");

    git(dir, "config", "diff.external", "harness-nonexistent-diff-command");
    git(dir, "config", "diff.test.textconv", "harness-nonexistent-textconv-command");
    git(dir, "config", "log.showSignature", "true");

    const commit = await service.getHistory(dir, { mode: "commit" });
    const blame = await service.getHistory(dir, { mode: "blame", ref: "HEAD", path: "file.txt" });

    assert.match(commit, /\+updated/);
    assert.match(blame, /updated/);

    git(dir, "config", "filter.test.clean", "harness-nonexistent-filter-command");
    await writeFile(join(dir, ".gitattributes"), "file.txt diff=test filter=test\n");

    await assert.rejects(service.getHistory(dir, { mode: "blame", path: "file.txt" }), {
        code: "GIT_UNSAFE_REPOSITORY"
    });

    assert.equal(await service.getHistory(dir, { mode: "file", path: "file.txt" }), "updated\n");
});

test("history config validation and rendering marks truncated output", () =>
{
    assert.throws(() => resolveConfig({ maxHistoryEntries: 0 }));

    const full = "commit abc\n";
    const long = full + "x".repeat(2000);
    const clipped = renderHistory(long, 1000);

    assert.equal(renderHistory(full, 1000), full);
    assert.equal(clipped.length, 1000);
    assert.match(clipped, /^commit abc/);
    assert.match(clipped, /\[History output truncated\./);
});

test("branch create requires approval and preserves dirty files and index", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    await writeFile(join(dir, "file.txt"), "staged\n");
    git(dir, "add", "--", "file.txt");
    await writeFile(join(dir, "file.txt"), "worktree\n");
    await writeFile(join(dir, "notes.txt"), "untracked\n");

    const before = await service.getStatus(dir);
    const staged = git(dir, "diff", "--cached");
    let calls = 0;

    const result = await service.changeBranch(dir, {
        action: "create",
        target: "feature/approval"
    }, async reason =>
    {
        calls++;
        assert.match(reason, /feature\/approval/);
        assert.ok(reason.includes(before.state.commit!));
        assert.match(reason, /preserved/);
        assert.equal(git(dir, "branch", "--show-current").trim(), "main");

        return "allowed-once";
    });

    assert.equal(calls, 1);
    assert.equal(result.state.branch, "feature/approval");
    assert.equal(result.state.commit, before.state.commit);
    assert.deepEqual(result.files, before.files);
    assert.equal(git(dir, "diff", "--cached"), staged);
    assert.equal(await readFile(join(dir, "file.txt"), "utf8"), "worktree\n");
    assert.equal(await readFile(join(dir, "notes.txt"), "utf8"), "untracked\n");
});

test("rejected, cancelled and unavailable approval never create a branch", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    const before = await service.getStatus(dir);
    const outcomes = [
        ["rejected", "GIT_APPROVAL_REJECTED"],
        ["cancelled", "GIT_APPROVAL_CANCELLED"],
        ["unavailable", "GIT_APPROVAL_UNAVAILABLE"]
    ] as const;

    for (const [outcome, code] of outcomes)
    {
        let calls = 0;

        await assert.rejects(service.changeBranch(dir, {
            action: "create",
            target: "feature/denied"
        }, async () =>
        {
            calls++;
            return outcome;
        }), { code });

        assert.equal(calls, 1);
        assert.deepEqual(await service.getStatus(dir), before);
        assert.deepEqual((await service.getBranches(dir)).local, ["main"]);
    }
});

test("switch, detached checkout and create from explicit revision ask independently", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    const base = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "switch", "-c", "feature/source");
    await writeFile(join(dir, "file.txt"), "feature version\n");
    git(dir, "add", "--", "file.txt");
    git(dir, "-c", `core.hooksPath=${join(dir, ".git", "no-hooks")}`, "commit", "-m", "feature");

    const feature = git(dir, "rev-parse", "HEAD").trim();
    let calls = 0;
    const approve = async () =>
    {
        calls++;
        return "allowed-once" as const;
    };

    const main = await service.changeBranch(dir, { action: "switch", target: "main" }, approve);

    assert.equal(main.state.branch, "main");
    assert.equal(main.state.commit, base);
    assert.equal(await readFile(join(dir, "file.txt"), "utf8"), "original\n");

    const detached = await service.changeBranch(dir, { action: "checkout", target: feature }, approve);

    assert.equal(detached.state.detached, true);
    assert.equal(detached.state.commit, feature);
    assert.equal(detached.state.branch, null);

    const created = await service.changeBranch(dir, {
        action: "create",
        target: "feature/from-base",
        from: base
    }, approve);

    assert.equal(created.state.branch, "feature/from-base");
    assert.equal(created.state.commit, base);
    assert.equal(calls, 3);
    assert.equal(git(dir, "rev-parse", "main").trim(), base);
    assert.equal(git(dir, "rev-parse", "feature/source").trim(), feature);
});

test("protected names, dirty switch and invalid targets fail without approval", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    git(dir, "branch", "feature/source");
    await writeFile(join(dir, "file.txt"), "dirty\n");

    let calls = 0;
    const approve = async () =>
    {
        calls++;
        return "allowed-once" as const;
    };

    await assert.rejects(service.changeBranch(dir, {
        action: "create", target: "master"
    }, approve), { code: "GIT_PROTECTED_BRANCH" });

    await assert.rejects(service.changeBranch(dir, {
        action: "switch", target: "feature/source"
    }, approve), { code: "GIT_DIRTY_WORKTREE" });

    await assert.rejects(service.changeBranch(dir, {
        action: "create", target: "feature/source"
    }, approve), { code: "GIT_BRANCH_EXISTS" });

    await assert.rejects(service.changeBranch(dir, {
        action: "switch", target: "origin/missing"
    }, approve), { code: "GIT_BRANCH_NOT_FOUND" });

    await assert.rejects(service.changeBranch(dir, {
        action: "create", target: "-f"
    }, approve), { code: "GIT_INVALID_ARGS" });

    assert.equal(calls, 0);
    assert.equal((await service.getState(dir)).branch, "main");
    assert.equal(await readFile(join(dir, "file.txt"), "utf8"), "dirty\n");
});

test("stale approved branch target is rejected before switch", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    const base = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "branch", "feature/target");
    git(dir, "switch", "-c", "feature/other");
    git(dir, "-c", `core.hooksPath=${join(dir, ".git", "no-hooks")}`, "commit", "--allow-empty", "-m", "other");

    const other = git(dir, "rev-parse", "HEAD").trim();
    git(dir, "switch", "main");

    await assert.rejects(service.changeBranch(dir, {
        action: "switch", target: "feature/target"
    }, async () =>
    {
        git(dir, "update-ref", "refs/heads/feature/target", other);
        return "allowed-once";
    }), { code: "GIT_STALE_STATE" });

    const state = await service.getState(dir);

    assert.equal(state.branch, "main");
    assert.equal(state.commit, base);
});

test("sandbox policy can block before approval and after the decision", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    let writable = false;
    let calls = 0;

    const assertWritable = () =>
    {
        if (!writable)
            throw new Error("read-only");
    };

    const approve = async () =>
    {
        calls++;
        writable = false;
        return "allowed-once" as const;
    };

    const args = { action: "create", target: "feature/blocked" } as const;

    await assert.rejects(service.changeBranch(dir, args, approve, undefined, assertWritable), /read-only/);
    assert.equal(calls, 0);

    writable = true;

    await assert.rejects(service.changeBranch(dir, args, approve, undefined, assertWritable), /read-only/);
    assert.equal(calls, 1);
    assert.equal((await service.getState(dir)).branch, "main");
});

test("mutation argv is prepared only after an allowed approval", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    let prepared = 0;
    const prepare = async (argv: readonly string[]) =>
    {
        prepared++;
        assert.ok(argv.includes("switch"));
        return argv;
    };

    const args = { action: "create", target: "feature/prepared" } as const;

    await assert.rejects(service.changeBranch(
        dir, args, async () => "rejected", undefined, undefined, prepare
    ), { code: "GIT_APPROVAL_REJECTED" });

    assert.equal(prepared, 0);

    const result = await service.changeBranch(
        dir, args, async () => "allowed-once", undefined, undefined, prepare
    );

    assert.equal(prepared, 1);
    assert.equal(result.state.branch, "feature/prepared");
});

test("mutation preparation failure never falls back to direct Git", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    await assert.rejects(service.changeBranch(dir, {
        action: "create", target: "feature/no-fallback"
    }, async () => "allowed-once", undefined, undefined, async () =>
    {
        throw new Error("sandbox unavailable");
    }), /sandbox unavailable/);

    assert.deepEqual((await service.getBranches(dir)).local, ["main"]);
});

test("unborn repository can create a working branch with approval", async t =>
{
    const { dir, service } = await fixture(t);
    await writeFile(join(dir, "file.txt"), "uncommitted\n");

    const state = await service.changeBranch(dir, {
        action: "create", target: "feature/bootstrap"
    }, async () => "allowed-once");

    assert.equal(state.state.branch, "feature/bootstrap");
    assert.equal(state.state.commit, null);
    assert.equal(state.state.changes.untracked, 1);
});

test("target revision with external smudge filter is refused before approval", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);

    git(dir, "switch", "-c", "feature/filter");
    await writeFile(join(dir, ".gitattributes"), "file.txt filter=external\n");
    git(dir, "add", "--", ".gitattributes");
    git(dir, "-c", `core.hooksPath=${join(dir, ".git", "no-hooks")}`, "commit", "-m", "filter attributes");
    git(dir, "switch", "main");
    git(dir, "config", "filter.external.smudge", "unexpected-external-program");

    let calls = 0;

    await assert.rejects(service.changeBranch(dir, {
        action: "switch", target: "feature/filter"
    }, async () =>
    {
        calls++;
        return "allowed-once";
    }), { code: "GIT_UNSAFE_REPOSITORY" });

    assert.equal(calls, 0);
    assert.equal((await service.getState(dir)).branch, "main");
});

test("commit stages only approved files and preserves unrelated working changes", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");

    const parent = git(dir, "rev-parse", "HEAD").trim();

    await writeFile(join(dir, "file.txt"), "approved change\n");
    await writeFile(join(dir, "new file.txt"), "approved new file\n");
    await writeFile(join(dir, "unrelated.txt"), "leave untracked\n");

    const before = await readFile(join(dir, ".git", "index"));
    let calls = 0;

    const result = await service.commit(dir, {
        message: "Test selected files",
        files: ["new file.txt", "file.txt"]
    }, async reason =>
    {
        calls++;

        assert.match(reason, /Test selected files/);
        assert.match(reason, /\+approved change/);
        assert.match(reason, /approved new file/);
        assert.ok(!reason.includes("unrelated.txt"));
        assert.deepEqual(await readFile(join(dir, ".git", "index")), before);
        assert.equal(git(dir, "rev-parse", "HEAD").trim(), parent);

        return "allowed-once";
    });

    assert.equal(calls, 1);
    assert.equal(result.state.branch, "feature/commit");
    assert.notEqual(result.state.commit, parent);
    assert.equal(git(dir, "rev-parse", "HEAD^").trim(), parent);
    assert.equal(git(dir, "log", "-1", "--format=%s").trim(), "Test selected files");
    assert.equal(git(dir, "show", "HEAD:file.txt"), "approved change\n");
    assert.equal(git(dir, "show", "HEAD:new file.txt"), "approved new file\n");
    assert.deepEqual(result.files.map(file => file.path), ["unrelated.txt"]);
    assert.equal(result.state.changes.staged, 0);
    assert.equal(git(dir, "rev-parse", "main").trim(), parent);
});

test("commit rejection, cancellation and unavailable approval preserve HEAD and index", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");
    await writeFile(join(dir, "file.txt"), "pending\n");

    const before = await service.getStatus(dir);
    const index = await readFile(join(dir, ".git", "index"));
    const outcomes = [
        ["rejected", "GIT_APPROVAL_REJECTED"],
        ["cancelled", "GIT_APPROVAL_CANCELLED"],
        ["unavailable", "GIT_APPROVAL_UNAVAILABLE"]
    ] as const;

    for (const [outcome, code] of outcomes)
    {
        let calls = 0;

        await assert.rejects(service.commit(dir, {
            message: "Must not commit",
            files: ["file.txt"]
        }, async () =>
        {
            calls++;
            return outcome;
        }), { code });

        assert.equal(calls, 1);
        assert.deepEqual(await service.getStatus(dir), before);
        assert.deepEqual(await readFile(join(dir, ".git", "index")), index);
        assert.equal(await readFile(join(dir, "file.txt"), "utf8"), "pending\n");
    }
});

test("protected branches, detached HEAD and nonempty index are rejected before approval", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    await writeFile(join(dir, "file.txt"), "pending\n");

    const args = { message: "Blocked", files: ["file.txt"] };
    let calls = 0;

    const approve = async () =>
    {
        calls++;
        return "allowed-once" as const;
    };

    await assert.rejects(service.commit(dir, args, approve), { code: "GIT_PROTECTED_BRANCH" });

    git(dir, "switch", "-c", "master");
    await assert.rejects(service.commit(dir, args, approve), { code: "GIT_PROTECTED_BRANCH" });

    git(dir, "switch", "--detach", "HEAD");
    await assert.rejects(service.commit(dir, args, approve), { code: "GIT_DETACHED_HEAD" });

    git(dir, "switch", "-c", "feature/commit");
    git(dir, "add", "--", "file.txt");

    const index = await readFile(join(dir, ".git", "index"));

    await assert.rejects(service.commit(dir, args, approve), { code: "GIT_INDEX_NOT_EMPTY" });

    assert.equal(calls, 0);
    assert.deepEqual(await readFile(join(dir, ".git", "index")), index);
});

test("commit rejects invalid, duplicate, directory, ignored and unchanged paths", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");

    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "src", "new.txt"), "new\n");
    await writeFile(join(dir, ".gitignore"), "ignored.txt\n");
    await writeFile(join(dir, "ignored.txt"), "ignored\n");

    let calls = 0;
    const approve = async () =>
    {
        calls++;
        return "allowed-once" as const;
    };

    for (const files of [[], ["../outside"], [".git/config"], ["src"], ["*"],
        ["file.txt"], ["ignored.txt"], ["src/new.txt", "src/new.txt"], ["C:/file.txt"]])
    {
        await assert.rejects(service.commit(dir, { message: "Invalid", files }, approve), {
            code: "GIT_INVALID_ARGS"
        });
    }

    await assert.rejects(service.commit(dir, { message: " ", files: ["src/new.txt"] }, approve), {
        code: "GIT_INVALID_ARGS"
    });

    assert.equal(calls, 0);
});

test("commit rejects content changes during approval even if status is identical", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");
    await writeFile(join(dir, "file.txt"), "before approval\n");

    const before = await service.getStatus(dir);
    const index = await readFile(join(dir, ".git", "index"));

    await assert.rejects(service.commit(dir, {
        message: "Stale",
        files: ["file.txt"]
    }, async () =>
    {
        await writeFile(join(dir, "file.txt"), "after approval\n");
        return "allowed-once";
    }), { code: "GIT_STALE_STATE" });

    assert.deepEqual(await service.getStatus(dir), before);
    assert.deepEqual(await readFile(join(dir, ".git", "index")), index);
    assert.equal(await readFile(join(dir, "file.txt"), "utf8"), "after approval\n");
});

test("commit rejects index changes during approval and does not reset user staging", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");
    await writeFile(join(dir, "file.txt"), "selected\n");
    await writeFile(join(dir, "other.txt"), "staged by user\n");

    const head = git(dir, "rev-parse", "HEAD").trim();

    await assert.rejects(service.commit(dir, { message: "Stale", files: ["file.txt"] }, async () =>
    {
        git(dir, "add", "--", "other.txt");
        return "allowed-once";
    }), { code: "GIT_STALE_STATE" });

    assert.equal(git(dir, "rev-parse", "HEAD").trim(), head);
    assert.equal(git(dir, "diff", "--cached", "--name-only").trim(), "other.txt");
});

test("commit supports deleted tracked files and an initial commit on a working branch", async t =>
{
    const { dir, service } = await fixture(t);
    git(dir, "symbolic-ref", "HEAD", "refs/heads/feature/bootstrap");
    await writeFile(join(dir, "file.txt"), "initial\n");

    const initial = await service.commit(dir, {
        message: "Initial commit",
        files: ["file.txt"]
    }, async () => "allowed-once");

    assert.ok(initial.state.commit);
    assert.equal(initial.state.dirty, false);

    await rm(join(dir, "file.txt"));

    const deleted = await service.commit(dir, {
        message: "Delete file",
        files: ["file.txt"]
    }, async reason =>
    {
        assert.match(reason, /deleted file mode/);
        return "allowed-once";
    });

    assert.equal(deleted.state.dirty, false);
    assert.equal(git(dir, "ls-tree", "--name-only", "HEAD"), "");
});

test("commit refuses new files with external clean filters", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");
    git(dir, "config", "filter.test.clean", "unexpected-external-program");
    await writeFile(join(dir, ".gitattributes"), "new.txt filter=test\n");
    await writeFile(join(dir, "new.txt"), "filtered\n");

    let calls = 0;

    await assert.rejects(service.commit(dir, { message: "Unsafe", files: ["new.txt"] }, async () =>
    {
        calls++;
        return "allowed-once";
    }), { code: "GIT_UNSAFE_REPOSITORY" });

    assert.equal(calls, 0);
});

test("commit sandbox preparation never runs before approval or falls back to direct mutation", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");
    await writeFile(join(dir, "file.txt"), "selected\n");

    const before = await service.getStatus(dir);
    const index = await readFile(join(dir, ".git", "index"));
    const args = { message: "Sandbox", files: ["file.txt"] };
    let prepared = 0;

    const prepare = async () =>
    {
        prepared++;
        throw new Error("sandbox unavailable");
    };

    await assert.rejects(service.commit(dir, args, async () => "rejected", undefined, undefined, prepare), {
        code: "GIT_APPROVAL_REJECTED"
    });

    assert.equal(prepared, 0);

    await assert.rejects(service.commit(dir, args, async () => "allowed-once", undefined, undefined, prepare), /sandbox unavailable/);

    assert.equal(prepared, 1);
    assert.deepEqual(await service.getStatus(dir), before);
    assert.deepEqual(await readFile(join(dir, ".git", "index")), index);
});

test("commit and branch share the mutation lock", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");
    await writeFile(join(dir, "file.txt"), "selected\n");

    await service.commit(dir, { message: "Commit", files: ["file.txt"] }, async () =>
    {
        await assert.rejects(service.changeBranch(dir, {
            action: "create",
            target: "feature/concurrent"
        }, async () => "allowed-once"), { code: "GIT_OPERATION_IN_PROGRESS" });

        return "allowed-once";
    });

    assert.deepEqual((await service.getBranches(dir)).local, ["feature/commit", "main"]);
});

test("commit refuses read-only policy before asking", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");
    await writeFile(join(dir, "file.txt"), "pending\n");

    let calls = 0;

    await assert.rejects(service.commit(dir, {
        message: "Read only",
        files: ["file.txt"]
    }, async () =>
    {
        calls++;
        return "allowed-once";
    }, undefined, () =>
    {
        throw new Error("read-only");
    }), /read-only/);

    assert.equal(calls, 0);
    assert.equal((await service.getState(dir)).changes.staged, 0);
});

test("commit failure after staging leaves index intact for user review", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");
    await writeFile(join(dir, "file.txt"), "selected\n");

    const head = git(dir, "rev-parse", "HEAD").trim();

    await assert.rejects(service.commit(dir, {
        message: "Will fail",
        files: ["file.txt"]
    }, async () => "allowed-once", undefined, undefined, async argv =>
    {
        if (argv.includes("commit-tree"))
            throw new Error("sandbox failed after staging");

        return argv;
    }), /sandbox failed after staging/);

    assert.equal(git(dir, "rev-parse", "HEAD").trim(), head);
    assert.equal(git(dir, "diff", "--cached", "--name-only").trim(), "file.txt");
    assert.equal(await readFile(join(dir, "file.txt"), "utf8"), "selected\n");
});

test("commit refuses a tree changed by concurrent staging after index verification", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");
    await writeFile(join(dir, "file.txt"), "selected\n");
    await writeFile(join(dir, "other.txt"), "external staging\n");

    const head = git(dir, "rev-parse", "HEAD").trim();

    await assert.rejects(service.commit(dir, {
        message: "Stale tree",
        files: ["file.txt"]
    }, async () => "allowed-once", undefined, undefined, async argv =>
    {
        if (argv.includes("write-tree"))
            git(dir, "add", "--", "other.txt");

        return argv;
    }), { code: "GIT_STALE_STATE" });

    assert.equal(git(dir, "rev-parse", "HEAD").trim(), head);
    assert.equal(git(dir, "diff", "--cached", "--name-only").trim(), "file.txt\nother.txt");
});

test("commit compare-and-swap never overwrites an externally moved branch", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    const base = git(dir, "rev-parse", "HEAD").trim();

    git(dir, "switch", "-c", "feature/other");
    git(dir, "commit", "--allow-empty", "-m", "Other commit");
    const other = git(dir, "rev-parse", "HEAD").trim();

    git(dir, "switch", "-c", "feature/commit", base);
    await writeFile(join(dir, "file.txt"), "selected\n");

    await assert.rejects(service.commit(dir, {
        message: "Stale ref",
        files: ["file.txt"]
    }, async () => "allowed-once", undefined, undefined, async argv =>
    {
        if (argv.includes("update-ref"))
            git(dir, "update-ref", "refs/heads/feature/commit", other, base);

        return argv;
    }), { code: "GIT_COMMAND_FAILED" });

    assert.equal(git(dir, "rev-parse", "refs/heads/feature/commit").trim(), other);
    assert.equal(git(dir, "rev-parse", "main").trim(), base);
});

test("commit rejects symbolic branch aliases before approval", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "symbolic-ref", "refs/heads/feature/alias", "refs/heads/main");
    git(dir, "symbolic-ref", "HEAD", "refs/heads/feature/alias");
    await writeFile(join(dir, "file.txt"), "selected\n");

    let calls = 0;

    await assert.rejects(service.commit(dir, {
        message: "Alias",
        files: ["file.txt"]
    }, async () =>
    {
        calls++;
        return "allowed-once";
    }), { code: "GIT_PROTECTED_BRANCH" });

    assert.equal(calls, 0);
});

test("commit refuses an approval preview that exceeds the configured budget", async t =>
{
    const { dir, executor } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");
    await writeFile(join(dir, "large.txt"), "x".repeat(2000));

    const service = new GitService(executor, resolveConfig({ maxOutputChars: 1000 }));
    let calls = 0;

    await assert.rejects(service.commit(dir, {
        message: "Large change",
        files: ["large.txt"]
    }, async () =>
    {
        calls++;
        return "allowed-once";
    }), { code: "GIT_OUTPUT_OVERFLOW" });

    assert.equal(calls, 0);
    assert.equal((await service.getState(dir)).changes.staged, 0);
});

test("commit does not execute repository reference-transaction hooks", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");
    await writeFile(join(dir, "file.txt"), "selected\n");

    const hooks = join(dir, ".git", "test-hooks");
    await mkdir(hooks);
    await writeFile(join(hooks, "reference-transaction"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    git(dir, "config", "core.hooksPath", hooks);

    const result = await service.commit(dir, {
        message: "No external hooks",
        files: ["file.txt"]
    }, async () => "allowed-once");

    assert.equal(result.createdCommit, result.state.commit);
    assert.equal(result.committedBranch, "feature/commit");
    assert.equal(result.state.dirty, false);
});

test("commit requires configured Git identity", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");
    git(dir, "config", "user.name", "");
    git(dir, "config", "user.email", "");
    await writeFile(join(dir, "file.txt"), "selected\n");

    let calls = 0;

    await assert.rejects(service.commit(dir, {
        message: "Missing identity",
        files: ["file.txt"]
    }, async () =>
    {
        calls++;
        return "allowed-once";
    }), { code: "GIT_IDENTITY_REQUIRED" });

    assert.equal(calls, 0);
});

test("commit verifies CRLF normalization and binary new-file content", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    git(dir, "switch", "-c", "feature/commit");
    git(dir, "config", "core.autocrlf", "true");

    await writeFile(join(dir, "file.txt"), "new line\r\n");
    await writeFile(join(dir, "binary.dat"), Buffer.from([0, 65, 10]));

    const result = await service.commit(dir, {
        message: "Normalized and binary files",
        files: ["file.txt", "binary.dat"]
    }, async reason =>
    {
        assert.match(reason, /Base64: AEEK/);
        return "allowed-once";
    });

    assert.equal(result.state.dirty, false);
    assert.equal(git(dir, "show", "HEAD:file.txt"), "new line\n");
    assert.equal(git(dir, "show", "HEAD:binary.dat"), "\0A\n");
});

test("commit publishes only to the approved branch if HEAD switches at publication", async t =>
{
    const { dir, service } = await fixture(t);
    await initialCommit(dir);
    const parent = git(dir, "rev-parse", "HEAD").trim();

    git(dir, "switch", "-c", "feature/commit");
    await writeFile(join(dir, "file.txt"), "selected\n");

    const result = await service.commit(dir, {
        message: "Exact branch",
        files: ["file.txt"]
    }, async () => "allowed-once", undefined, undefined, async argv =>
    {
        if (argv.includes("update-ref"))
            git(dir, "switch", "main");

        return argv;
    });

    assert.equal(result.committedBranch, "feature/commit");
    assert.equal(result.state.branch, "main");
    assert.equal(result.state.commit, parent);
    assert.equal(git(dir, "rev-parse", "main").trim(), parent);
    assert.equal(git(dir, "rev-parse", "feature/commit").trim(), result.createdCommit);
    assert.equal(git(dir, "show", "feature/commit:file.txt"), "selected\n");
});
