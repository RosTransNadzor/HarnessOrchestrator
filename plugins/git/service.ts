import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep, win32 } from "node:path";
import type { ResolvedConfig } from "./config.ts";
import { GitError } from "./errors.ts";
import type { GitExecutor } from "./executor.ts";
import type { GitBranches, GitChange, GitCommandResult, GitDiffArgs, GitHistoryArgs, GitState, GitStatus } from "./types.ts";

function emptyState(available: boolean): GitState
{
    return {
        available,
        initialized: false,
        repositoryRoot: null,
        branch: null,
        commit: null,
        shortCommit: null,
        detached: false,
        protectedBranch: false,
        dirty: false,
        changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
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

    let hasHead = false;
    let hasOid = false;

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
                path: match[1],
                index: xy[0],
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

            if (kind === "u")
                state.changes.conflicted++;
            else
            {
                if (xy[0] !== ".")
                    state.changes.staged++;

                if (xy[1] !== ".")
                    state.changes.unstaged++;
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

    constructor(executor: GitExecutor, config: ResolvedConfig)
    {
        this.executor = executor;
        this.config = config;
    }

    private async findRepository(workingDirectory: string, signal?: AbortSignal): Promise<string | null>
    {
        if (!isAbsolute(workingDirectory))
            throw new GitError("GIT_OUTSIDE_WORKSPACE", "Session directory must be absolute.");

        const cwd = await realpath(workingDirectory);
        const result = await this.executor.execute(cwd, ["rev-parse", "--show-toplevel"], signal);

        if (result.exitCode !== 0 && /not a git repository/i.test(result.stderr))
            return null;

        const root = await realpath(checked(result).replace(/\r?\n$/, ""));
        const rel = relative(cwd, root);

        if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
        {
            throw new GitError(
                "GIT_OUTSIDE_WORKSPACE",
                "Repository root lies outside the session workspace. Open the repository root instead."
            );
        }

        return root;
    }

    private async assertSafeWorkingTree(root: string, signal?: AbortSignal): Promise<void>
    {
        // Reject external filters only when a tracked file selects one.
        const filters = await this.executor.execute(
            root,
            [
                "config",
                "--null",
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
                        root,
                        ["check-attr", "-z", "--stdin", "filter"],
                        signal,
                        paths
                    )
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
                        throw new GitError(
                            "GIT_UNSAFE_REPOSITORY",
                            "A tracked path uses an external Git filter; working-tree inspection is not enabled for it yet."
                        );
                    }
                }
            }
        }
        else if (filters.exitCode !== 1 || filters.stderr.trim())
            checked(filters);
    }

    async getStatus(workingDirectory: string, signal?: AbortSignal): Promise<GitStatus>
    {
        let root: string | null;

        try
        {
            root = await this.findRepository(workingDirectory, signal);
        }
        catch (error)
        {
            if (error instanceof GitError && error.code === "GIT_NOT_INSTALLED")
                return { state: emptyState(false), files: [] };

            throw error;
        }

        if (!root)
            return { state: emptyState(true), files: [] };

        await this.assertSafeWorkingTree(root, signal);

        const status = await this.executor.execute(
            root,
            [
                "status",
                "--porcelain=v2",
                "--branch",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=dirty"
            ],
            signal
        );

        return parseStatus(checked(status), root, this.config.protectedBranches);
    }

    private async resolveCommit(root: string, ref: string, signal?: AbortSignal): Promise<string>
    {
        const result = await this.executor.execute(
            root,
            ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
            signal
        );

        if (result.exitCode !== 0)
            throw new GitError("GIT_REF_NOT_FOUND", `Cannot resolve commit: ${ref}`);

        const oid = result.stdout.trim();

        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid))
            throw new GitError("GIT_INVALID_OUTPUT", "Invalid commit object ID.");

        return oid;
    }

    async getDiff(cwd: string, options: GitDiffArgs = {}, signal?: AbortSignal): Promise<string>
    {
        const path = validateDiffArgs(options);
        const root = await this.findRepository(cwd, signal);

        if (!root)
            throw new GitError("GIT_NOT_INITIALIZED", "No Git repository. Ask the user to initialize it.");

        const base = options.base === undefined
            ? undefined
            : await this.resolveCommit(root, options.base, signal);

        const target = options.target === undefined
            ? undefined
            : await this.resolveCommit(root, options.target, signal);

        if (!options.staged && target === undefined)
            await this.assertSafeWorkingTree(root, signal);

        const args = [
            "--literal-pathspecs",
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--no-relative",
            "--ignore-submodules=dirty",
            "--submodule=short"
        ];

        switch (options.format ?? "patch")
        {
            case "patch":
                args.push("--patch");
                break;

            case "stat":
                args.push("--stat");
                break;

            case "name_status":
                args.push("--name-status");
                break;
        }

        if (options.staged)
            args.push("--cached");

        if (base !== undefined && target !== undefined)
        {
            if (options.merge_base)
                args.push(`${base}...${target}`);
            else
                args.push(base, target);
        }
        else if (base !== undefined)
        {
            args.push(base);
        }

        args.push("--");

        if (path !== undefined)
            args.push(path);

        return checked(await this.executor.execute(root, args, signal));
    }

    async getHistory(cwd: string, options: GitHistoryArgs = {}, signal?: AbortSignal): Promise<string>
    {
        const input = validateHistoryArgs(options, this.config.maxHistoryEntries);
        const root = await this.findRepository(cwd, signal);

        if (!root)
            throw new GitError("GIT_NOT_INITIALIZED", "No Git repository. Ask the user to initialize it.");

        const commit = await this.resolveCommit(root, input.ref ?? "HEAD", signal);

        switch (input.mode)
        {
            case "log":
                return this.getLog(root, commit, input.limit, input.path, signal);

            case "commit":
                return this.showCommit(root, commit, signal);

            case "file":
                return this.showFile(root, commit, input.path!, signal);

            case "blame":
                return this.blame(root, commit, input, signal);
        }
    }

    private async getLog(
        root: string,
        commit: string,
        limit: number,
        path: string | undefined,
        signal?: AbortSignal
    ): Promise<string>
    {
        const args = [
            "--literal-pathspecs",
            "log",
            "--no-notes",
            "--no-show-signature",
            "--no-decorate",
            "--no-color",
            "--no-patch",
            "--encoding=UTF-8",
            "--format=%H %as %an %s",
            "-n",
            String(limit),
            commit,
            "--"
        ];

        if (path !== undefined)
            args.push(path);

        const output = checked(await this.executor.execute(root, args, signal));

        return output || "No matching commits.";
    }

    private async showCommit(root: string, commit: string, signal?: AbortSignal): Promise<string>
    {
        const args = [
            "show",
            "--no-notes",
            "--no-show-signature",
            "--no-decorate",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-relative",
            "--submodule=short",
            "--ignore-submodules=dirty",
            "--diff-merges=first-parent",
            "--encoding=UTF-8",
            "--format=fuller",
            "--patch",
            commit,
            "--"
        ];

        return checked(await this.executor.execute(root, args, signal));
    }

    private async showFile(
        root: string,
        commit: string,
        path: string,
        signal?: AbortSignal
    ): Promise<string>
    {
        const result = await this.executor.execute(
            root,
            ["cat-file", "blob", `${commit}:${path}`],
            signal
        );

        if (result.exitCode !== 0)
        {
            throw new GitError(
                "GIT_FILE_NOT_FOUND",
                `Cannot read a file at ${commit}:${path}: ${result.stderr.slice(0, 500)}`
            );
        }

        if (result.stdout.includes("\0"))
            throw new GitError("GIT_BINARY_FILE", "Binary file content is not supported by git_history.");

        return result.stdout || "File is empty.";
    }

    private async blame(
        root: string,
        commit: string,
        input: ValidatedHistoryArgs,
        signal?: AbortSignal
    ): Promise<string>
    {
        if (input.ref === undefined)
            await this.assertSafeWorkingTree(root, signal);

        const args = [
            "-c", "blame.showEmail=false",
            "-c", "blame.blankBoundary=false",
            "-c", "blame.showRoot=true",
            "blame",
            "--no-textconv",
            "--ignore-revs-file", "",
            "--no-progress",
            "--root",
            "--date=short",
            "-l"
        ];

        if (input.start_line !== undefined || input.end_line !== undefined)
        {
            const start = input.start_line ?? 1;
            const end = input.end_line ?? "";

            args.push("-L", `${start},${end}`);
        }

        if (input.ref !== undefined)
            args.push(commit);

        args.push("--", input.path!);

        const output = checked(await this.executor.execute(root, args, signal));

        return output || "No lines to annotate.";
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

function validateRef(ref: string | undefined): void
{
    if (ref === undefined)
        return;

    if (typeof ref !== "string"
        || ref.length > 1024
        || !ref.trim()
        || ref !== ref.trim()
        || ref.startsWith("-")
        || /[\x00-\x1f\x7f]/.test(ref))
    {
        throw new GitError("GIT_INVALID_ARGS", "Expected a branch, tag, or commit revision.");
    }
}

function validateDiffArgs(options: GitDiffArgs): string | undefined
{
    validateRef(options.base);
    validateRef(options.target);

    if (options.target !== undefined && options.base === undefined)
        throw new GitError("GIT_INVALID_ARGS", "target requires base.");

    if (options.staged && options.target !== undefined)
        throw new GitError("GIT_INVALID_ARGS", "staged cannot be combined with target.");

    if (options.merge_base && (options.base === undefined || options.target === undefined))
        throw new GitError("GIT_INVALID_ARGS", "merge_base requires both base and target.");

    if (options.format !== undefined
        && !["patch", "stat", "name_status"].includes(options.format))
    {
        throw new GitError("GIT_INVALID_ARGS", "Unsupported diff format.");
    }

    if ((options.staged !== undefined && typeof options.staged !== "boolean")
        || (options.merge_base !== undefined && typeof options.merge_base !== "boolean"))
    {
        throw new GitError("GIT_INVALID_ARGS", "staged and merge_base must be boolean.");
    }

    return validatePath(options.path);
}

function validatePath(value: string | undefined): string | undefined
{
    if (value === undefined)
        return undefined;

    if (typeof value !== "string" || !value.trim() || value.includes("\0"))
        throw new GitError("GIT_INVALID_ARGS", "Expected a non-empty repository-relative path.");

    const path = value.replace(/\\/g, "/");

    if (isAbsolute(path)
        || win32.isAbsolute(path)
        || /^[a-z]:/i.test(path)
        || path.split("/").some(part => part === ".." || part.toLowerCase() === ".git"))
    {
        throw new GitError("GIT_INVALID_ARGS", "path must stay inside the repository.");
    }

    return path;
}

export function renderDiff(output: string, maxChars: number): string
{
    if (!output)
        return "No differences. Untracked files are not included in git diff.";

    if (output.length <= maxChars)
        return output;

    const notice = "\n[Diff truncated. Narrow the path or use stat/name_status.]";
    let prefix = output.slice(0, maxChars - notice.length);

    if (/[\uD800-\uDBFF]$/.test(prefix))
        prefix = prefix.slice(0, -1);

    return prefix + notice;
}

interface ValidatedHistoryArgs extends GitHistoryArgs
{
    mode: NonNullable<GitHistoryArgs["mode"]>;
    limit: number;
}

function validateHistoryArgs(options: GitHistoryArgs, maxEntries: number): ValidatedHistoryArgs
{
    const mode = options.mode ?? "log";

    if (!["log", "commit", "file", "blame"].includes(mode))
        throw new GitError("GIT_INVALID_ARGS", "Unsupported history mode.");

    if (options.limit !== undefined && mode !== "log")
        throw new GitError("GIT_INVALID_ARGS", "limit is only supported in log mode.");

    const limit = options.limit ?? Math.min(10, maxEntries);

    if (!Number.isInteger(limit) || limit < 1 || limit > maxEntries)
        throw new GitError("GIT_INVALID_ARGS", `limit must be between 1 and ${maxEntries}.`);

    if (mode === "commit" && options.path !== undefined)
        throw new GitError("GIT_INVALID_ARGS", "commit mode does not accept path.");

    if ((mode === "file" || mode === "blame") && options.path === undefined)
        throw new GitError("GIT_INVALID_ARGS", `${mode} mode requires path.`);

    if (mode !== "blame"
        && (options.start_line !== undefined || options.end_line !== undefined))
    {
        throw new GitError("GIT_INVALID_ARGS", "Line ranges are only supported in blame mode.");
    }

    for (const line of [options.start_line, options.end_line])
    {
        if (line !== undefined && (!Number.isSafeInteger(line) || line < 1 || line > 2147483647))
            throw new GitError("GIT_INVALID_ARGS", "Line numbers must be positive integers.");
    }

    if (options.start_line !== undefined
        && options.end_line !== undefined
        && options.end_line < options.start_line)
    {
        throw new GitError("GIT_INVALID_ARGS", "end_line cannot be less than start_line.");
    }

    validateRef(options.ref);

    const path = validatePath(options.path);

    return { ...options, mode, limit, path };
}

export function renderHistory(output: string, maxChars: number): string
{
    if (output.length <= maxChars)
        return output;

    const notice = "\n[History output truncated. Narrow the path, limit or line range.]";
    let prefix = output.slice(0, maxChars - notice.length);

    if (/[\uD800-\uDBFF]$/.test(prefix))
        prefix = prefix.slice(0, -1);

    return prefix + notice;
}
