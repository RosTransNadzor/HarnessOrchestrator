import type { SubprocessRuntime, SubprocessHandle } from "@deepseek-ai/dsh-subprocess";
import { isAbsolute } from "node:path";
import type { ResolvedConfig } from "./config.ts";
import { GitError } from "./errors.ts";
import type { GitCommandResult, GitPrepareArgv } from "./types.ts";

export type GitSubprocess = Pick<SubprocessRuntime, "resolveExecutable" | "spawn">;
const RAW_MAX_BYTES = 8 * 1024 * 1024;

function gitEnvironment(): NodeJS.ProcessEnv
{
    const env: NodeJS.ProcessEnv = {};

    for (const key of Object.keys(process.env))
    {
        if (/^GIT_/i.test(key))
            env[key] = undefined;
    }

    return {
        ...env,
        LC_ALL: "C",
        GIT_TERMINAL_PROMPT: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_OPTIONAL_LOCKS: "0"
    };
}

export class GitExecutor
{
    private readonly subprocess: GitSubprocess;
    private readonly config: ResolvedConfig;

    constructor(subprocess: GitSubprocess, config: ResolvedConfig)
    {
        this.subprocess = subprocess;
        this.config = config;
    }

    async execute(
        cwd: string,
        args: readonly string[],
        signal?: AbortSignal,
        input?: string,
        prepare?: GitPrepareArgv
    ): Promise<GitCommandResult>
    {
        if (!isAbsolute(cwd))
            throw new GitError("GIT_COMMAND_FAILED", "Git requires an absolute working directory.");

        const start = performance.now();
        const timeout = AbortSignal.timeout(this.config.timeoutMs);
        const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

        const check = () =>
        {
            if (signal?.aborted)
                throw new GitError("GIT_ABORTED", "Git operation cancelled.");

            if (timeout.aborted)
                throw new GitError("GIT_TIMEOUT", "Git operation timed out.");
        };

        check();

        let executable: string;

        try
        {
            executable = await this.subprocess.resolveExecutable(this.config.executable, undefined, combined);
        }
        catch (cause)
        {
            check();
            throw new GitError("GIT_NOT_INSTALLED", "Git executable could not be resolved.", { cause });
        }

        check();

        let argv: readonly string[] = [
            executable,
            "--no-pager",
            "--no-optional-locks",
            "-c", "core.fsmonitor=false",
            "-c", "core.untrackedCache=false",
            ...args
        ];

        if (prepare)
        {
            try
            {
                argv = await prepare(argv, combined);
            }
            catch (error)
            {
                check();
                throw error;
            }
        }

        check();

        let handle: SubprocessHandle | undefined;

        try
        {
            handle = this.subprocess.spawn({
                argv,
                cwd,
                env: gitEnvironment(),
                stdio: {
                    stdin: input === undefined ? "ignore" : { data: input },
                    stdout: { maxBytes: RAW_MAX_BYTES },
                    stderr: { maxBytes: 65536 }
                },
                graceMs: 3000,
                signal: combined
            });

            const outcome = await handle.done;

            if (!await handle.waitForExit(combined))
            {
                check();
                throw new GitError("GIT_COMMAND_FAILED", "Git process range did not settle.");
            }

            check();

            if (outcome.exitCode === null || outcome.signal !== null)
                throw new GitError("GIT_COMMAND_FAILED", `Git terminated by signal ${outcome.signal ?? "unknown"}.`);

            const stdout = handle.collected.stdout?.readFrom(0);
            const stderr = handle.collected.stderr?.readFrom(0);

            if (!stdout || !stderr)
                throw new GitError("GIT_COMMAND_FAILED", "Git output collectors unavailable.");

            if (stdout.lossy || Buffer.byteLength(stdout.text, "utf8") > RAW_MAX_BYTES)
                throw new GitError("GIT_OUTPUT_OVERFLOW", "Git output exceeds the raw parsing budget.");

            return {
                exitCode: outcome.exitCode,
                stdout: stdout.text,
                stderr: stderr.text,
                stderrTruncated: stderr.lossy,
                durationMs: Math.round(performance.now() - start)
            };
        }
        catch (cause)
        {
            if (handle)
            {
                handle.terminate();
                await Promise.allSettled([handle.done]);

                if (!await handle.waitForExit())
                    throw new GitError("GIT_COMMAND_FAILED", "Git process cleanup failed.", { cause });
            }

            check();

            if (cause instanceof GitError)
                throw cause;

            throw new GitError("GIT_COMMAND_FAILED", "Could not execute Git.", { cause });
        }
    }
}
