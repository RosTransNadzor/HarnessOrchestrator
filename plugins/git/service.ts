import { realpath, lstat, mkdtemp, rm, readFile } from "node:fs/promises";
import { isAbsolute, relative, sep, win32, join } from "node:path";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import {
    assertBranchAllowed,
    assertBranchNameAllowed,
    validateBranchArgs,
    validateCommitArgs,
    assertCommitAllowed
} from "./policy.ts";
import type { ResolvedConfig } from "./config.ts";
import { GitError } from "./errors.ts";
import type { GitExecutor } from "./executor.ts";
import type {
    GitApproval,
    GitBranchArgs,
    GitCommitArgs,
    GitCommitResult,
    GitBranches,
    GitChange,
    GitCommandResult,
    GitDiffArgs,
    GitHistoryArgs,
    GitPrepareArgv,
    GitState,
    GitStatus
} from "./types.ts";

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

    state.protectedBranch = state.branch !== null
        && protectedBranches.some(name => name.toLowerCase() === state.branch!.toLowerCase());
    state.dirty = files.length > 0;
    return { state, files };
}

interface BranchPlan
{
    root: string;
    state: GitState;
    files: GitChange[];
    commit: string | null;
}

const COMMIT_FILE_MAX_BYTES = 8 * 1024 * 1024;
const COMMIT_DIFF_ARGS = [
    "--literal-pathspecs", "diff", "--binary", "--full-index", "--no-renames",
    "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative",
    "--src-prefix=a/", "--dst-prefix=b/", "--unified=3"
];

interface CommitIndexEntry
{
    path: string;
    mode: string;
    oid: string;
}

interface CommitFile
{
    path: string;
    oid: string | null;
    mode: string | null;
    digest: string | null;
}

interface CommitPlan
{
    root: string;
    branch: string;
    parent: string | null;
    author: string;
    committer: string;
    files: CommitFile[];
    index: CommitIndexEntry[];
    tracked: string[];
    preview: string;
    trackedPatch: string;
}

export class GitService
{
    private readonly activeMutations = new Set<string>();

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

    async changeBranch(
        cwd: string,
        args: GitBranchArgs,
        approve: GitApproval,
        signal?: AbortSignal,
        assertWritable: () => void = () => {},
        prepareMutation?: GitPrepareArgv
    ): Promise<GitStatus>
    {
        validateBranchArgs(args);
        assertBranchNameAllowed(args, this.config.protectedBranches);
        assertWritable();

        const plan = await this.prepareBranch(cwd, args, signal);

        if (this.activeMutations.has(plan.root))
            throw new GitError("GIT_OPERATION_IN_PROGRESS", "A Git mutation is already pending.");

        this.activeMutations.add(plan.root);

        try
        {
            const reason = [
                `Git ${args.action}: ${JSON.stringify(args.target)}`,
                `Repository: ${JSON.stringify(plan.root)}`,
                `Current branch: ${plan.state.branch ?? "detached HEAD"}`,
                `Current commit: ${plan.state.commit ?? "none"}`,
                `Target commit: ${plan.commit ?? "unborn branch"}`,
                plan.state.dirty ? "Existing local changes will be preserved." : "Working tree is clean."
            ].join("\n");

            signal?.throwIfAborted();
            const outcome = await approve(reason);

            switch (outcome)
            {
                case "allowed-once":
                    break;

                case "rejected":
                    throw new GitError("GIT_APPROVAL_REJECTED", "User rejected the branch operation.");

                case "cancelled":
                    throw new GitError("GIT_APPROVAL_CANCELLED", "Branch approval was cancelled.");

                default:
                    throw new GitError("GIT_APPROVAL_UNAVAILABLE", "Branch approval is unavailable.");
            }

            signal?.throwIfAborted();
            assertWritable();

            let current: BranchPlan;

            try
            {
                current = await this.prepareBranch(cwd, args, signal);
            }
            catch (cause)
            {
                signal?.throwIfAborted();
                throw new GitError("GIT_STALE_STATE", "Repository no longer matches the approved operation.", { cause });
            }

            if (JSON.stringify(plan) !== JSON.stringify(current))
                throw new GitError("GIT_STALE_STATE", "Repository changed during approval. Request a new approval.");

            assertWritable();
            signal?.throwIfAborted();

            const hooks = await mkdtemp(join(tmpdir(), "harness-git-hooks-"));

            try
            {
                const command = [
                    "-c", `core.hooksPath=${hooks}`,
                    "-c", "protocol.allow=never",
                    "switch", "--no-guess", "--no-recurse-submodules", "--no-overwrite-ignore"
                ];

                switch (args.action)
                {
                    case "create":
                        command.push("--no-track", "-c", args.target);

                        if (plan.commit !== plan.state.commit && plan.commit !== null)
                            command.push(plan.commit);
                        break;

                    case "switch":
                        command.push("--", args.target);
                        break;

                    case "checkout":
                        command.push("--detach", plan.commit!);
                        break;
                }

                checked(await this.executor.execute(plan.root, command, signal, undefined, prepareMutation));
            }
            finally
            {
                await rm(hooks, { recursive: true, force: true });
            }

            return await this.getStatus(plan.root, signal);
        }
        finally
        {
            this.activeMutations.delete(plan.root);
        }
    }

    async commit(
        cwd: string,
        args: GitCommitArgs,
        approve: GitApproval,
        signal?: AbortSignal,
        assertWritable: () => void = () => {},
        prepareMutation?: GitPrepareArgv
    ): Promise<GitCommitResult>
    {
        const input = validateCommitArgs(args);
        assertWritable();

        const root = await this.findRepository(cwd, signal);

        if (!root)
            throw new GitError("GIT_NOT_INITIALIZED", "No Git repository. Ask the user to initialize it.");

        if (this.activeMutations.has(root))
            throw new GitError("GIT_OPERATION_IN_PROGRESS", "A Git mutation is already pending.");

        this.activeMutations.add(root);

        try
        {
            const plan = await this.prepareCommit(cwd, input, signal);

            if (plan.root !== root)
                throw new GitError("GIT_STALE_STATE", "Repository directory changed before approval.");

            const reason = [
                `Git commit on ${JSON.stringify(plan.branch)}`,
                `Repository: ${JSON.stringify(plan.root)}`,
                `Parent: ${plan.parent ?? "initial commit"}`,
                `Author: ${plan.author}`,
                `Committer: ${plan.committer}`,
                `Message: ${JSON.stringify(input.message)}`,
                `Files: ${JSON.stringify(input.files)}`,
                "Changes:",
                plan.preview
            ].join("\n");

            if (reason.length > this.config.maxOutputChars)
                throw new GitError("GIT_OUTPUT_OVERFLOW", "Approval would omit changes. Commit fewer or smaller files.");

            signal?.throwIfAborted();
            const outcome = await approve(reason);

            switch (outcome)
            {
                case "allowed-once":
                    break;

                case "rejected":
                    throw new GitError("GIT_APPROVAL_REJECTED", "User rejected the commit.");

                case "cancelled":
                    throw new GitError("GIT_APPROVAL_CANCELLED", "Commit approval was cancelled.");

                default:
                    throw new GitError("GIT_APPROVAL_UNAVAILABLE", "Commit approval is unavailable.");
            }

            signal?.throwIfAborted();
            assertWritable();

            let current: CommitPlan;

            try
            {
                current = await this.prepareCommit(cwd, input, signal);
            }
            catch (cause)
            {
                signal?.throwIfAborted();
                throw new GitError("GIT_STALE_STATE", "Repository no longer matches the approved commit.", { cause });
            }

            if (JSON.stringify(plan) !== JSON.stringify(current))
                throw new GitError("GIT_STALE_STATE", "Commit inputs changed during approval. Request a new approval.");

            const hooks = await mkdtemp(join(tmpdir(), "harness-git-hooks-"));

            let createdCommit: string;

            try
            {
                const options = [
                    "-c", `core.hooksPath=${hooks}`,
                    "-c", "protocol.allow=never",
                    "-c", "maintenance.auto=false",
                    "-c", "gc.auto=0",
                    "-c", "user.useConfigOnly=true"
                ];

                assertWritable();
                signal?.throwIfAborted();

                // Stage only the approved paths. Never reset the index on failure.
                checked(await this.executor.execute(
                    root,
                    [...options, "--literal-pathspecs", "add", "--pathspec-from-file=-", "--pathspec-file-nul"],
                    signal,
                    input.files.join("\0") + "\0",
                    prepareMutation
                ));

                const expected = await this.verifyStagedCommit(plan, signal);
                const tree = checked(await this.executor.execute(
                    root, [...options, "write-tree"], signal, undefined, prepareMutation
                )).trim();

                this.assertObjectId(tree);
                const treeEntries = await this.readTree(root, tree, signal);
                this.assertCommitEntries(expected, treeEntries);

                const command = [...options, "commit-tree", tree, "--no-gpg-sign", "-F", "-"];

                if (plan.parent !== null)
                    command.push("-p", plan.parent);

                const commit = checked(await this.executor.execute(
                    root, command, signal, input.message, prepareMutation
                )).trim();

                this.assertObjectId(commit);
                await this.verifyCommitObject(plan, commit, signal);
                await this.assertCommitHead(plan, signal);
                this.assertCommitEntries(expected, await this.readIndex(root, signal));
                assertWritable();
                signal?.throwIfAborted();

                // Publish only the approved immutable tree to the exact branch, using a compare-and-swap.
                checked(await this.executor.execute(
                    root,
                    [...options, "update-ref", "--no-deref", "-m", "commit: " + input.message.split(/\r?\n/)[0],
                        `refs/heads/${plan.branch}`, commit, plan.parent ?? "0".repeat(commit.length)],
                    signal,
                    undefined,
                    prepareMutation
                ));

                createdCommit = commit;
            }
            finally
            {
                await rm(hooks, { recursive: true, force: true });
            }

            try
            {
                const status = await this.getStatus(root, signal);

                return {
                    ...status,
                    createdCommit,
                    committedBranch: plan.branch
                };
            }
            catch (cause)
            {
                throw new GitError(
                    "GIT_COMMAND_FAILED",
                    `Commit ${createdCommit} was published on ${plan.branch}, but status inspection failed. Do not retry the commit.`,
                    { cause }
                );
            }
        }
        finally
        {
            this.activeMutations.delete(root);
        }
    }

    private async prepareCommit(cwd: string, input: GitCommitArgs, signal?: AbortSignal): Promise<CommitPlan>
    {
        const { state, files } = await this.getStatus(cwd, signal);
        const root = state.repositoryRoot;

        if (!state.available)
            throw new GitError("GIT_NOT_INSTALLED", "Git is not installed.");

        if (!root)
            throw new GitError("GIT_NOT_INITIALIZED", "No Git repository. Ask the user to initialize it.");

        assertCommitAllowed(state, this.config.protectedBranches);
        await this.assertLocalRepository(root, signal);
        await this.assertSafeBranchTree(root, state.commit, signal);
        await this.assertDirectBranch(root, state.branch!, signal);

        const selected = input.files.map(path => files.find(file => file.path === path));

        if (selected.some(file => !file))
            throw new GitError("GIT_INVALID_ARGS", "Each commit path must name one changed, non-ignored file.");

        await this.assertSafeCommitFilters(root, input.files, signal);

        const index = await this.readIndex(root, signal);
        const fileMode = await this.executor.execute(root, ["config", "--bool", "--get", "core.filemode"], signal);
        const trustFileMode = fileMode.exitCode === 1 && !fileMode.stderr.trim()
            ? true
            : checked(fileMode).trim() === "true";

        const snapshots: CommitFile[] = [];
        const previews: string[] = [];
        const tracked: string[] = [];

        for (const file of selected as GitChange[])
        {
            signal?.throwIfAborted();

            const snapshot = await this.snapshotCommitFile(root, file, index, trustFileMode, signal);
            snapshots.push(snapshot.file);

            if (snapshot.preview !== undefined)
                previews.push(snapshot.preview);
            else
                tracked.push(file.path);
        }

        if (tracked.length > 0)
        {
            previews.unshift(checked(await this.executor.execute(
                root,
                [...COMMIT_DIFF_ARGS, "--", ...tracked],
                signal
            )));
        }

        const identity = async (kind: "GIT_AUTHOR_IDENT" | "GIT_COMMITTER_IDENT") =>
        {
            const result = await this.executor.execute(root, ["-c", "user.useConfigOnly=true", "var", kind], signal);

            if (result.exitCode !== 0)
                throw new GitError("GIT_IDENTITY_REQUIRED", "Configure Git user.name and user.email before committing.");

            const value = result.stdout.trim().replace(/ \d+ [+-]\d{4}$/, "");

            if (!/^.+ <[^<>]+>$/.test(value))
                throw new GitError("GIT_INVALID_OUTPUT", "Could not determine Git identity.");

            return value;
        };

        return {
            root,
            branch: state.branch!,
            parent: state.commit,
            author: await identity("GIT_AUTHOR_IDENT"),
            committer: await identity("GIT_COMMITTER_IDENT"),
            files: snapshots,
            index: [...index.values()],
            tracked,
            preview: previews.join("\n"),
            trackedPatch: tracked.length > 0 ? previews[0] : ""
        };
    }

    private async assertSafeCommitFilters(root: string, paths: string[], signal?: AbortSignal): Promise<void>
    {
        const filters = await this.executor.execute(
            root, ["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process)$"], signal
        );

        if (filters.exitCode === 1 && !filters.stderr.trim())
            return;

        const names = new Set(checked(filters).split("\0").filter(Boolean)
            .map(key => key.slice(7, key.lastIndexOf("."))));

        const fields = checked(await this.executor.execute(
            root, ["check-attr", "-z", "--stdin", "filter"], signal, paths.join("\0") + "\0"
        )).split("\0");

        if (fields.pop() !== "" || fields.length !== paths.length * 3)
            throw new GitError("GIT_INVALID_OUTPUT", "Incomplete Git attribute output.");

        for (let i = 0; i < fields.length; i += 3)
        {
            if (fields[i] !== paths[i / 3] || fields[i + 1] !== "filter" || names.has(fields[i + 2]))
                throw new GitError("GIT_UNSAFE_REPOSITORY", "Commit paths with external Git filters are not supported.");
        }
    }

    private async readIndex(root: string, signal?: AbortSignal): Promise<Map<string, CommitIndexEntry>>
    {
        const raw = checked(await this.executor.execute(root, ["ls-files", "--stage", "-z"], signal));
        const entries = new Map<string, CommitIndexEntry>();

        for (const record of raw.split("\0").filter(Boolean))
        {
            const match = /^(\d{6}) ([0-9a-f]{40}|[0-9a-f]{64}) 0\t([\s\S]+)$/.exec(record);

            if (!match || entries.has(match[3]))
                throw new GitError("GIT_UNSAFE_REPOSITORY", "Unexpected or conflicted index entry.");

            entries.set(match[3], { path: match[3], mode: match[1], oid: match[2] });
        }

        return entries;
    }

    private async snapshotCommitFile(
        root: string,
        change: GitChange,
        index: Map<string, CommitIndexEntry>,
        trustFileMode: boolean,
        signal?: AbortSignal
    ): Promise<{ file: CommitFile; preview?: string }>
    {
        const path = change.path;
        const previous = index.get(path);

        if (previous && !["100644", "100755"].includes(previous.mode))
            throw new GitError("GIT_UNSAFE_REPOSITORY", "Only regular files can be committed by this tool.");

        let absolute = root;
        const parts = path.split("/");

        for (const [i, part] of parts.entries())
        {
            absolute = join(absolute, part);
            const metadata = await lstat(absolute).catch(error =>
            {
                if ((error as NodeJS.ErrnoException).code === "ENOENT")
                    return undefined;

                throw error;
            });

            if (!metadata)
            {
                if (previous && change.worktree === "D")
                    return { file: { path, oid: null, mode: null, digest: null } };

                throw new GitError("GIT_STALE_STATE", "Selected file is missing.");
            }

            if (metadata.isSymbolicLink() || (i < parts.length - 1 && !metadata.isDirectory()))
                throw new GitError("GIT_UNSAFE_REPOSITORY", "Symbolic links and non-directory parents are not supported.");

            if (i < parts.length - 1)
                continue;

            if (!metadata.isFile())
                throw new GitError("GIT_UNSAFE_REPOSITORY", "Only regular files can be committed by this tool.");

            if (metadata.size > COMMIT_FILE_MAX_BYTES)
                throw new GitError("GIT_OUTPUT_OVERFLOW", "Selected file exceeds the commit inspection budget.");

            const content = await readFile(absolute, { signal });

            if (content.length > COMMIT_FILE_MAX_BYTES)
                throw new GitError("GIT_OUTPUT_OVERFLOW", "Selected file exceeds the commit inspection budget.");

            const oid = checked(await this.executor.execute(
                root, ["hash-object", `--path=${path}`, "--", path], signal
            )).trim();

            if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid))
                throw new GitError("GIT_INVALID_OUTPUT", "Invalid file object ID.");

            const mode = trustFileMode && (metadata.mode & 0o100) !== 0
                ? "100755"
                : trustFileMode ? "100644" : previous?.mode ?? "100644";

            const file = {
                path,
                oid,
                mode,
                digest: createHash("sha256").update(content).digest("hex")
            };

            if (previous)
                return { file };

            const text = content.toString("utf8");
            const binary = content.includes(0) || !Buffer.from(text, "utf8").equals(content);
            const preview = [
                `New file ${JSON.stringify(path)} (${mode}, Git blob ${oid}; working-tree content before Git normalization):`,
                binary ? `Base64: ${content.toString("base64")}` : JSON.stringify(text)
            ].join("\n");

            return { file, preview };
        }

        throw new GitError("GIT_INVALID_ARGS", "Invalid commit path.");
    }

    private assertObjectId(oid: string): void
    {
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid))
            throw new GitError("GIT_INVALID_OUTPUT", "Invalid Git object ID.");
    }

    private async assertDirectBranch(root: string, branch: string, signal?: AbortSignal): Promise<void>
    {
        const result = await this.executor.execute(
            root, ["symbolic-ref", "--quiet", `refs/heads/${branch}`], signal
        );

        if (result.exitCode !== 1 || result.stderr.trim())
            throw new GitError("GIT_UNSAFE_REPOSITORY", "Commit requires an ordinary local branch, not a symbolic branch reference.");
    }

    private async readTree(root: string, tree: string, signal?: AbortSignal): Promise<Map<string, CommitIndexEntry>>
    {
        const raw = checked(await this.executor.execute(root, ["ls-tree", "-r", "-z", tree], signal));
        const entries = new Map<string, CommitIndexEntry>();

        for (const record of raw.split("\0").filter(Boolean))
        {
            const match = /^(\d{6}) blob ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]+)$/.exec(record);

            if (!match || entries.has(match[3]))
                throw new GitError("GIT_UNSAFE_REPOSITORY", "Unexpected tree entry.");

            entries.set(match[3], { path: match[3], mode: match[1], oid: match[2] });
        }

        return entries;
    }

    private assertCommitEntries(
        expected: Map<string, CommitIndexEntry>,
        actual: Map<string, CommitIndexEntry>
    ): void
    {
        if (actual.size !== expected.size || [...expected].some(([path, entry]) =>
        {
            const current = actual.get(path);
            return !current || current.oid !== entry.oid || current.mode !== entry.mode;
        }))
        {
            throw new GitError("GIT_STALE_STATE", "Index or tree does not match the approved files. Review the index before retrying.");
        }
    }

    private async verifyCommitObject(plan: CommitPlan, commit: string, signal?: AbortSignal): Promise<void>
    {
        const identity = checked(await this.executor.execute(
            plan.root,
            ["show", "--no-patch", "--no-show-signature", "--format=%an <%ae>%n%cn <%ce>", commit],
            signal
        )).trim().replace(/\r\n/g, "\n");

        if (identity !== `${plan.author}\n${plan.committer}`)
            throw new GitError("GIT_STALE_STATE", "Git identity changed. The commit was not published.");
    }

    private async assertCommitHead(plan: CommitPlan, signal?: AbortSignal): Promise<void>
    {
        const state = await this.getState(plan.root, signal);

        if (state.branch !== plan.branch || state.commit !== plan.parent || state.detached)
            throw new GitError("GIT_STALE_STATE", "HEAD changed after approval. Review the index before retrying.");

        await this.assertLocalRepository(plan.root, signal);
        await this.assertDirectBranch(plan.root, plan.branch, signal);
    }

    private async verifyStagedCommit(plan: CommitPlan, signal?: AbortSignal): Promise<Map<string, CommitIndexEntry>>
    {
        await this.assertCommitHead(plan, signal);
        await this.assertSafeCommitFilters(plan.root, plan.files.map(file => file.path), signal);

        const expected = new Map(plan.index.map(entry => [entry.path, entry]));

        for (const file of plan.files)
        {
            if (file.oid === null)
                expected.delete(file.path);
            else
                expected.set(file.path, { path: file.path, oid: file.oid, mode: file.mode! });
        }

        this.assertCommitEntries(expected, await this.readIndex(plan.root, signal));

        const staged = checked(await this.executor.execute(
            plan.root, ["diff", "--cached", "--name-only", "--no-renames", "-z"], signal
        )).split("\0").filter(Boolean).sort();

        if (JSON.stringify(staged) !== JSON.stringify(plan.files.map(file => file.path).sort()))
            throw new GitError("GIT_STALE_STATE", "Staged paths do not match the approved list. Review the index before retrying.");

        if (plan.tracked.length > 0)
        {
            const patch = checked(await this.executor.execute(
                plan.root, [...COMMIT_DIFF_ARGS, "--cached", "--", ...plan.tracked], signal
            ));

            if (patch !== plan.trackedPatch)
                throw new GitError("GIT_STALE_STATE", "Staged diff differs from approval. Review the index before retrying.");
        }

        return expected;
    }

    private async prepareBranch(cwd: string, args: GitBranchArgs, signal?: AbortSignal): Promise<BranchPlan>
    {
        const status = await this.getStatus(cwd, signal);
        const { state } = status;

        if (!state.available)
            throw new GitError("GIT_NOT_INSTALLED", "Git is not installed.");

        if (!state.repositoryRoot)
            throw new GitError("GIT_NOT_INITIALIZED", "No Git repository. Ask the user to initialize it.");

        const root = state.repositoryRoot;
        await this.assertLocalRepository(root, signal);

        let commit = state.commit;

        if (args.action === "checkout")
        {
            commit = await this.resolveCommit(root, args.target, signal);
        }
        else
        {
            const validated = await this.executor.execute(root, ["check-ref-format", "--branch", args.target], signal);

            if (validated.exitCode !== 0 || validated.stdout.trim() !== args.target)
                throw new GitError("GIT_INVALID_ARGS", "Invalid local branch name.");

            const refs = checked(await this.executor.execute(
                root, ["for-each-ref", "--format=%(refname)", "refs/heads"], signal
            )).split(/\r?\n/).filter(Boolean);

            const ref = `refs/heads/${args.target}`;

            if (args.action === "create")
            {
                if (refs.some(value => value.toLowerCase() === ref.toLowerCase()) || state.branch === args.target)
                    throw new GitError("GIT_BRANCH_EXISTS", "The target branch already exists.");

                if (args.from !== undefined)
                    commit = await this.resolveCommit(root, args.from, signal);
            }
            else
            {
                if (!refs.includes(ref))
                    throw new GitError("GIT_BRANCH_NOT_FOUND", "Local branch does not exist.");

                commit = await this.resolveCommit(root, ref, signal);
            }
        }

        assertBranchAllowed(args, state, commit);
        await this.assertSafeBranchTree(root, commit, signal);

        return { root, state, files: status.files, commit };
    }

    private async assertLocalRepository(root: string, signal?: AbortSignal): Promise<void>
    {
        const gitDir = join(root, ".git");
        const metadata = await lstat(gitDir);

        if (!metadata.isDirectory() || metadata.isSymbolicLink())
            throw new GitError("GIT_UNSAFE_REPOSITORY", "Git mutations require a standalone local repository.");

        const common = checked(await this.executor.execute(
            root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal
        )).replace(/\r?\n$/, "");

        if (relative(await realpath(gitDir), await realpath(common)) !== "")
            throw new GitError("GIT_UNSAFE_REPOSITORY", "External Git metadata is not supported for Git mutations.");

        for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_START"])
        {
            try
            {
                await lstat(join(gitDir, name));
            }
            catch (error)
            {
                if ((error as NodeJS.ErrnoException).code === "ENOENT")
                    continue;

                throw error;
            }

            throw new GitError("GIT_OPERATION_IN_PROGRESS", "Finish the existing Git operation before modifying the repository.");
        }
    }

    private async assertSafeBranchTree(root: string, commit: string | null, signal?: AbortSignal): Promise<void>
    {
        const sparse = await this.executor.execute(
            root, ["config", "--bool", "--get", "core.sparseCheckout"], signal
        );

        if (sparse.exitCode === 0 && sparse.stdout.trim() === "true")
            throw new GitError("GIT_UNSAFE_REPOSITORY", "Sparse checkout is not supported for branch changes.");

        if (sparse.exitCode !== 0 && (sparse.exitCode !== 1 || sparse.stderr.trim()))
            checked(sparse);

        const tracked = checked(await this.executor.execute(root, ["ls-files", "-v", "-z"], signal));

        if (tracked.split("\0").some(record => /^[Sa-z] /.test(record)))
            throw new GitError("GIT_UNSAFE_REPOSITORY", "Sparse or assume-unchanged files are not supported for branch changes.");

        const index = checked(await this.executor.execute(root, ["ls-files", "--stage", "-z"], signal));
        const tree = commit === null ? "" : checked(await this.executor.execute(
            root, ["ls-tree", "-r", "-z", commit], signal
        ));

        if ([index, tree].some(output => output.split("\0").some(record => record.startsWith("160000 "))))
            throw new GitError("GIT_UNSAFE_REPOSITORY", "Submodules are not supported for branch changes yet.");

        const filters = await this.executor.execute(
            root, ["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"], signal
        );

        if (filters.exitCode === 1 && !filters.stderr.trim())
            return;

        const names = new Set(checked(filters).split("\0").filter(Boolean)
            .map(key => key.slice(7, key.lastIndexOf("."))));

        const paths = [...new Set([
            ...index.split("\0").filter(Boolean).map(record => record.slice(record.indexOf("\t") + 1)),
            ...tree.split("\0").filter(Boolean).map(record => record.slice(record.indexOf("\t") + 1))
        ])];

        if (paths.length === 0)
            return;

        for (const source of [undefined, commit ?? undefined])
        {
            const command = ["check-attr", "-z", "--stdin"];

            if (source !== undefined)
                command.push(`--source=${source}`);

            command.push("filter");

            const output = checked(await this.executor.execute(root, command, signal, paths.join("\0") + "\0"));
            const fields = output.split("\0");

            if (fields.pop() !== "" || fields.length !== paths.length * 3)
                throw new GitError("GIT_INVALID_OUTPUT", "Incomplete Git attribute output.");

            for (let i = 0; i < fields.length; i += 3)
            {
                if (fields[i + 1] !== "filter" || names.has(fields[i + 2]))
                    throw new GitError("GIT_UNSAFE_REPOSITORY", "Branch changes with external Git filters are not supported yet.");
            }
        }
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
export function renderStatus(value: GitStatus | GitBranches | GitCommitResult, maxChars: number): string
{
    const text = JSON.stringify(value);
    if (text.length <= maxChars) return text;

    const isStatus = "state" in value;
    const committed = "createdCommit" in value
        ? { createdCommit: value.createdCommit, committedBranch: value.committedBranch }
        : {};

    const base = isStatus ?
        { ...committed, state: value.state, files: [], totalFiles: value.files.length, truncated: true }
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
