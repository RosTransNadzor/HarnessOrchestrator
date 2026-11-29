export type GitErrorCode =
    | "GIT_NOT_INSTALLED" | "GIT_NOT_INITIALIZED" | "GIT_COMMAND_FAILED"
    | "GIT_TIMEOUT" | "GIT_ABORTED" | "GIT_OUTPUT_OVERFLOW"
    | "GIT_OUTSIDE_WORKSPACE" | "GIT_INVALID_OUTPUT" | "GIT_UNSAFE_REPOSITORY";

// Kept independent of Cordis; tool boundary converts this into HarnessError.
export class GitError extends Error 
{
    readonly code: GitErrorCode;
    constructor(code: GitErrorCode, message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = "GitError";
        this.code = code;
    }
}
