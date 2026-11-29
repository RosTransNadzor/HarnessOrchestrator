export interface GitCommandResult
{
    exitCode: number;
    stdout: string;
    stderr: string;
    durationMs: number;
    stderrTruncated: boolean;
}

export interface GitChange
{
    path: string;
    index: string;
    worktree: string;
    kind: "tracked" | "renamed" | "untracked" | "conflicted";
    originalPath?: string;
}

export interface GitState
{
    available: boolean;
    initialized: boolean;
    repositoryRoot: string | null;
    branch: string | null;
    commit: string | null;
    shortCommit: string | null;
    detached: boolean;
    protectedBranch: boolean;
    dirty: boolean;
    changes:
    {
        staged: number;
        unstaged: number;
        untracked: number;
        conflicted: number;
    };
}

export interface GitStatus
{
    state: GitState;
    files: GitChange[];
}

export interface GitBranches
{
    current: string | null;
    detached: boolean;
    local: string[];
    remoteTracking: string[];
}

export interface GitDiffArgs
{
    base?: string;
    target?: string;
    path?: string;
    staged?: boolean;
    merge_base?: boolean;
    format?: "patch" | "stat" | "name_status";
}

export interface GitHistoryArgs
{
    mode?: "log" | "commit" | "file" | "blame";
    ref?: string;
    path?: string;
    limit?: number;
    start_line?: number;
    end_line?: number;
}

export interface GitBranchArgs
{
    action: "create" | "switch" | "checkout";
    target: string;
    from?: string;
}

export interface GitCommitArgs
{
    message: string;
    files: string[];
}

export interface GitCommitResult extends GitStatus
{
    createdCommit: string;
    committedBranch: string;
}

export type GitApprovalOutcome = "allowed-once" | "rejected" | "cancelled" | "unavailable";

export type GitApproval = (reason: string) => Promise<GitApprovalOutcome>;

export type GitPrepareArgv = (
    argv: readonly string[],
    signal: AbortSignal
) => Promise<readonly string[]>;
