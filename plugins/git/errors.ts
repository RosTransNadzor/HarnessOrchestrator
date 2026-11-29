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
    | "GIT_BINARY_FILE";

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
