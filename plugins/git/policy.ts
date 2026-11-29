import { GitError } from "./errors.ts";
import type { GitBranchArgs, GitCommitArgs, GitState } from "./types.ts";

export function validateBranchArgs(args: GitBranchArgs): void
{
    if (!["create", "switch", "checkout"].includes(args.action))
        throw new GitError("GIT_INVALID_ARGS", "Unsupported branch action.");

    for (const value of [args.target, args.from])
    {
        if (value === undefined)
            continue;

        if (typeof value !== "string"
            || !value.trim()
            || value !== value.trim()
            || value.length > 1024
            || value.startsWith("-")
            || /[\x00-\x1f\x7f]/.test(value))
        {
            throw new GitError("GIT_INVALID_ARGS", "Invalid branch or revision.");
        }
    }

    if (!args.target || (args.from !== undefined && args.action !== "create"))
        throw new GitError("GIT_INVALID_ARGS", "target is required; from is only valid for create.");

    if (args.action !== "checkout" && args.target.includes("@{"))
        throw new GitError("GIT_INVALID_ARGS", "Use a literal branch name.");
}

export function assertBranchNameAllowed(args: GitBranchArgs, protectedBranches: readonly string[]): void
{
    if (args.action === "create"
        && protectedBranches.some(name => name.toLowerCase() === args.target.toLowerCase()))
    {
        throw new GitError("GIT_PROTECTED_BRANCH", "Cannot create a protected branch.");
    }
}

export function assertBranchAllowed(args: GitBranchArgs, state: GitState, commit: string | null): void
{
    if (state.changes.conflicted > 0)
        throw new GitError("GIT_DIRTY_WORKTREE", "Resolve conflicts before changing branches.");

    const keepsRevision = args.action === "create" && commit === state.commit;

    if (state.dirty && !keepsRevision)
        throw new GitError("GIT_DIRTY_WORKTREE", "The working tree must be clean before switching revisions.");
}

export function validateCommitArgs(args: GitCommitArgs): GitCommitArgs
{
    if (typeof args.message !== "string"
        || !args.message.trim()
        || args.message.includes("\0")
        || args.message.length > 10000)
    {
        throw new GitError("GIT_INVALID_ARGS", "Commit message must be non-empty and at most 10000 characters.");
    }

    if (!Array.isArray(args.files) || args.files.length === 0 || args.files.length > 100)
        throw new GitError("GIT_INVALID_ARGS", "Specify between 1 and 100 individual changed files.");

    const files: string[] = [];

    for (const path of args.files)
    {
        if (typeof path !== "string"
            || !path.trim()
            || path.length > 1024
            || /[\\:\x00-\x1f\x7f]/.test(path)
            || path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git"))
        {
            throw new GitError("GIT_INVALID_ARGS", "Use literal repository-relative file paths with forward slashes.");
        }

        if (files.some(value => value.toLowerCase() === path.toLowerCase()))
            throw new GitError("GIT_INVALID_ARGS", "Duplicate commit path.");

        files.push(path);
    }

    return { message: args.message, files: files.sort() };
}

export function assertCommitAllowed(state: GitState, protectedBranches: readonly string[]): void
{
    if (state.detached || state.branch === null)
        throw new GitError("GIT_DETACHED_HEAD", "Create or switch to a local branch before committing.");

    if (protectedBranches.some(name => name.toLowerCase() === state.branch!.toLowerCase()))
        throw new GitError("GIT_PROTECTED_BRANCH", "Cannot commit to a protected branch.");

    if (state.changes.conflicted > 0)
        throw new GitError("GIT_DIRTY_WORKTREE", "Resolve conflicts before committing.");

    if (state.changes.staged > 0)
        throw new GitError("GIT_INDEX_NOT_EMPTY", "The index already contains staged changes. Ask the user to handle them first.");
}
