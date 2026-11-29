import { GitError } from "./errors.ts";
import type { GitBranchArgs, GitState } from "./types.ts";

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
