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
        git(dir, "init", "-b", "main");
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

    assert.equal(ok.exitCode, 0); assert.match(ok.stdout, /^git version /);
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

    git(dir, "branch", "feature/parser"); git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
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
