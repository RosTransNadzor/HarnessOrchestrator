import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubprocessHandle, SubprocessSpawnSpec, SubprocessOutputRead } from "@deepseek-ai/dsh-subprocess";
import { GitExecutor, type GitSubprocess } from "../executor.ts";
import { resolveConfig } from "../config.ts";
import { GitService, parseStatus, renderStatus } from "../service.ts";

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
            if (v === undefined) delete env[k]; else env[k] = v;
        }

        const child = spawn(
            spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env, windowsHide: true, 
                shell: false, 
                stdio: [typeof spec.stdio.stdin === "object" ? "pipe" : "ignore", "pipe", "pipe"]
            }
        );

        if (typeof spec.stdio.stdin === "object")
        { 
            child.stdin!.on("error", () => {}); child.stdin!.end(spec.stdio.stdin.data); 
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
            async waitForExit() { await done.catch(() => {}); return true; } 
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

    assert.notEqual(failure.exitCode, 0); assert.ok(failure.stderr);
});

test("executor cancels before launch", async t => 
{
    const { dir, executor } = await fixture(t, false);
    const c = new AbortController(); c.abort();

    await assert.rejects(
        executor.execute(dir, ["--version"], c.signal), { code: "GIT_ABORTED" }
    );
});

test("missing executable is distinguished from missing repo", async t => 
{
    const { dir } = await fixture(t, false);
    const { provider, close } = await transport(); t.after(close);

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

    await writeFile(join(dir, "file.txt"), "staged\n"); git(dir, "add", "--", "file.txt");
    await writeFile(join(dir, "file.txt"), "unstaged\n"); await writeFile(join(dir, "a space.txt"), "new");
    
    const before = await readFile(join(dir, ".git", "index"));
    const result = await service.getStatus(dir);

    assert.deepEqual(result.state.changes, { staged: 1, unstaged: 1, untracked: 1, conflicted: 0 });
    assert.ok(result.files.some(f => f.path === "a space.txt"));
    assert.deepEqual(await readFile(join(dir, ".git", "index")), before);
});

test("rename and branches including remote tracking refs", async t => 
{
    const { dir, service } = await fixture(t); await initialCommit(dir);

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
    const { dir, service } = await fixture(t); await initialCommit(dir);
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
    let terminated = false, waited = false;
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
                async waitForExit() { await done; waited = true; return true; } 
            };
        }
    };
    const keepAlive = setTimeout(() => {}, 1000);
    try {
        const executor = new GitExecutor(provider, resolveConfig({ timeoutMs: 15 }));

        await assert.rejects(executor.execute(tmpdir(), ["status"]), { code: "GIT_TIMEOUT" });
        assert.equal(terminated, true); assert.equal(waited, true);
    } 
    finally { 
        clearTimeout(keepAlive); 
    }
});
