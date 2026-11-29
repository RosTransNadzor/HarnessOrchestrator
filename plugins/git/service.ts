import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import type { ResolvedConfig } from "./config.ts";
import { GitError } from "./errors.ts";
import type { GitExecutor } from "./executor.ts";
import type { GitBranches, GitChange, GitCommandResult, GitState, GitStatus } from "./types.ts";

function emptyState(available: boolean): GitState 
{
    return { 
        available, 
        initialized: false, 
        repositoryRoot: null,
         branch: null, commit: null, 
         shortCommit: null, detached: false, 
         protectedBranch: false, 
         dirty: false, changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 } 
    };
}

function checked(result: GitCommandResult): string 
{
    if (result.exitCode !== 0) 
        throw new GitError("GIT_COMMAND_FAILED", `Git failed (exit ${result.exitCode}): ${result.stderr.slice(0, 1500)}`);
    return result.stdout;
}

// Porcelain v2 -z: paths containing spaces, tabs, and newlines remain unambiguous.
export function parseStatus(
    raw: string, root: string, 
    protectedBranches: readonly string[]): GitStatus 
{
    if (!raw.endsWith("\0")) 
        throw new GitError("GIT_INVALID_OUTPUT", "Incomplete Git status output.");

    const records = raw.split("\0");
    records.pop();
    const state = emptyState(true);
    state.initialized = true;
    state.repositoryRoot = root;
    const files: GitChange[] = [];

    let hasHead = false, hasOid = false;

    for (let i = 0; i < records.length; i++)
    {
        const record = records[i];

        if (record.startsWith("# branch.oid ")) 
        {
            const oid = record.slice(13);
            if (oid !== "(initial)" && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)) 
                throw new GitError("GIT_INVALID_OUTPUT", "Invalid HEAD object ID.");

            state.commit = oid === "(initial)" ? null : oid;
            state.shortCommit = state.commit?.slice(0, 12) ?? null;
            hasOid = true;
        } 
        else if (record.startsWith("# branch.head ")) 
        {
            const head = record.slice(14);
            state.detached = head === "(detached)";
            state.branch = state.detached ? null : head;
            hasHead = true;
        } 
        else if (record.startsWith("# ")) 
        {
            continue;
        } 
        else if (record.startsWith("? ")) 
        {
            files.push({ path: record.slice(2), index: "?", worktree: "?", kind: "untracked" });
            state.changes.untracked++;
        } 
        else if (/^[12u] /.test(record)) 
        {
            const kind = record[0];
            const fields = kind === "1" ? 8 : kind === "2" ? 9 : 10;
            // Strip exactly the fixed metadata fields; retain the full path.
            const match = new RegExp(`^(?:[^ ]+ ){${fields}}([\\s\\S]+)$`).exec(record);
            const xy = record.slice(2, 4);
            if (!match || !/^[.MADRCUT]{2}$/.test(xy)) 
                throw new GitError("GIT_INVALID_OUTPUT", "Malformed Git status record.");

            const file: GitChange = 
            { 
                path: match[1], index: xy[0], 
                worktree: xy[1], 
                kind: kind === "u" ? "conflicted" : kind === "2" ? "renamed" : "tracked" 
            };

            if (kind === "2") 
            {
                const original = records[++i];
                if (!original) 
                    throw new GitError("GIT_INVALID_OUTPUT", "Missing rename source.");
                file.originalPath = original;
            }

            files.push(file);

            if (kind === "u") state.changes.conflicted++;

            else 
            {
                if (xy[0] !== ".") state.changes.staged++;
                if (xy[1] !== ".") state.changes.unstaged++;
            }
        } 
        else 
        {
            throw new GitError("GIT_INVALID_OUTPUT", "Unknown Git status record.");
        }
    }
    if (!hasHead || !hasOid) 
        throw new GitError("GIT_INVALID_OUTPUT", "Git status lacks branch metadata.");

    state.protectedBranch = state.branch !== null && protectedBranches.includes(state.branch);
    state.dirty = files.length > 0;
    return { state, files };
}

export class GitService 
{
    private readonly executor: GitExecutor;
    private readonly config: ResolvedConfig;
    constructor(executor: GitExecutor, config: ResolvedConfig) {
        this.executor = executor;
        this.config = config;
    }

    async getStatus(workingDirectory: string, signal?: AbortSignal): Promise<GitStatus> 
    {
        if (!isAbsolute(workingDirectory)) 
            throw new GitError("GIT_OUTSIDE_WORKSPACE", "Session directory must be absolute.");
        const cwd = await realpath(workingDirectory);
        let result: GitCommandResult;

        try 
        {
            result = await this.executor.execute(cwd, ["rev-parse", "--show-toplevel"], signal);
        } 
        catch (error) 
        {
            if (error instanceof GitError && error.code === "GIT_NOT_INSTALLED") 
                return { state: emptyState(false), files: [] };
            throw error;
        }

        if (result.exitCode !== 0 && /not a git repository/i.test(result.stderr)) 
            return { state: emptyState(true), files: [] };

        const root = await realpath(checked(result).replace(/\r?\n$/, ""));
        const rel = relative(cwd, root);
        if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
        {
            throw new GitError("GIT_OUTSIDE_WORKSPACE", "Repository root lies outside the session workspace. Open the repository root instead.");
        }
        // Avoid invoking a repository-configured external clean/process filter.
        // Git for Windows may install LFS filters globally even in projects that
        // do not use them. Only refuse when a tracked path selects such a filter.
        const filters = await this.executor.execute(
            root, 
            ["config", "--null", 
                "--name-only", 
                "--get-regexp", 
                "^filter\\..*\\.(clean|process)$"
            ], 
            signal
        );
        if (filters.exitCode === 0) 
        {
            const names = new Set(filters.stdout.split("\0").filter(Boolean)
                .map(key => key.slice(7, key.lastIndexOf("."))));

            const paths = checked(
                await this.executor.execute(root, ["ls-files", "--cached", "-z"], signal)
            );

            if (paths) 
            {
                const attributes = checked(
                    await this.executor.execute(
                        root, ["check-attr", "-z", "--stdin", "filter"], 
                        signal, paths)
                );

                const fields = attributes.split("\0");

                if (fields.pop() !== "" 
                    || fields.length % 3 !== 0 
                    || fields.length / 3 !== paths.split("\0").length - 1) 
                {
                    throw new GitError("GIT_INVALID_OUTPUT", "Incomplete Git attribute output.");
                }
                for (let i = 0; i < fields.length; i += 3) 
                {
                    if (fields[i + 1] !== "filter" || names.has(fields[i + 2])) 
                    {
                        throw new GitError("GIT_UNSAFE_REPOSITORY", "A tracked path uses an external Git filter; status is not enabled for it yet.");
                    }
                }
            }
        } 
        else if (filters.exitCode !== 1 || filters.stderr.trim()) 
            checked(filters);

        const status = await this.executor.execute(
            root, 
            ["status", "--porcelain=v2", "--branch", "-z", 
                "--untracked-files=all", "--ignore-submodules=dirty"
            ], 
            signal
        );
        return parseStatus(checked(status), root, this.config.protectedBranches);
    }

    async getState(cwd: string, signal?: AbortSignal): Promise<GitState> 
    {
        return (await this.getStatus(cwd, signal)).state;
    }

    async getBranches(cwd: string, signal?: AbortSignal): Promise<GitBranches> 
    {
        const state = await this.getState(cwd, signal);
        if (!state.available) 
            throw new GitError("GIT_NOT_INSTALLED", "Git is not installed.");

        if (!state.initialized || !state.repositoryRoot) 
            throw new GitError("GIT_NOT_INITIALIZED", "No Git repository. Ask the user to initialize it.");
        
        const output = checked(
            await this.executor.execute(state.repositoryRoot, 
                ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"], 
                signal
            )
        );

        const refs = output.split(/\r?\n/).filter(Boolean);
        return { 
            current: state.branch, detached: state.detached, 
            local: refs.filter(v => v.startsWith("refs/heads/")).map(v => v.slice(11)), 
            remoteTracking: refs.filter(v => v.startsWith("refs/remotes/")).map(v => v.slice(13)) 
        };
    }
}

// Return valid bounded JSON, never cut a path or pretend a partial list is complete.
export function renderStatus(value: GitStatus | GitBranches, maxChars: number): string 
{
    const text = JSON.stringify(value);
    if (text.length <= maxChars) return text;

    const isStatus = "state" in value;
    const base = isStatus ? 
        { state: value.state, files: [], totalFiles: value.files.length, truncated: true } 
        : 
        { current: value.current, 
            detached: value.detached, 
            local: [], remoteTracking: [], 
            totalLocal: value.local.length, 
            totalRemoteTracking: value.remoteTracking.length, 
            truncated: true 
        };

    const compact = JSON.stringify(base);
    
    if (compact.length > maxChars) 
        throw new GitError("GIT_OUTPUT_OVERFLOW", "Git summary exceeds the display budget.");
    return compact;
}
