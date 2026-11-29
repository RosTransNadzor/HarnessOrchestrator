export interface GitCommandResult {
    exitCode: number;
    stdout: string;
    stderr: string;
    durationMs: number;
    stderrTruncated: boolean;
}

export interface GitChange {
    path: string;
    index: string;
    worktree: string;
    kind: "tracked" | "renamed" | "untracked" | "conflicted";
    originalPath?: string;
}

export interface GitState {
    available: boolean;
    initialized: boolean;
    repositoryRoot: string | null;
    branch: string | null;
    commit: string | null;
    shortCommit: string | null;
    detached: boolean;
    protectedBranch: boolean;
    dirty: boolean;
    changes: { staged: number; unstaged: number; untracked: number; conflicted: number };
}

export interface GitStatus {
    state: GitState;
    files: GitChange[];
}

export interface GitBranches {
    current: string | null;
    detached: boolean;
    local: string[];
    remoteTracking: string[];
}
