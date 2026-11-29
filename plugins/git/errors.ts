export type GitErrorCode =
    | "GIT_NOT_INSTALLED"
    | "GIT_NOT_INITIALIZED"
    | "GIT_COMMAND_FAILED"
    | "GIT_TIMEOUT"
    | "GIT_ABORTED"
    | "GIT_OUTPUT_OVERFLOW"
    | "GIT_OUTSIDE_WORKSPACE"
    | "GIT_INVALID_OUTPUT"
    | "GIT_UNSAFE_REPOSITORY"
    | "GIT_INVALID_ARGS"
    | "GIT_REF_NOT_FOUND"
    | "GIT_FILE_NOT_FOUND"
    | "GIT_BINARY_FILE"
    | "GIT_PROTECTED_BRANCH"
    | "GIT_DIRTY_WORKTREE"
    | "GIT_BRANCH_EXISTS"
    | "GIT_BRANCH_NOT_FOUND"
    | "GIT_APPROVAL_REJECTED"
    | "GIT_APPROVAL_CANCELLED"
    | "GIT_APPROVAL_UNAVAILABLE"
    | "GIT_STALE_STATE"
    | "GIT_SANDBOX_READ_ONLY"
    | "GIT_OPERATION_IN_PROGRESS"
    | "GIT_DETACHED_HEAD"
    | "GIT_INDEX_NOT_EMPTY"
    | "GIT_IDENTITY_REQUIRED";

export class GitError extends Error
{
    readonly code: GitErrorCode;

    constructor(code: GitErrorCode, message: string, options?: ErrorOptions)
    {
        super(message, options);
        this.name = "GitError";
        this.code = code;
    }
}
