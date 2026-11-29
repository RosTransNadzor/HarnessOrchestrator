import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-working-directory";
import type {} from "@deepseek-ai/dsh-user-approval";
import type {} from "@deepseek-ai/dsh-sandbox-policy";
import type {} from "@deepseek-ai/dsh-sandbox";
import { defineTool, ToolContextUnavailableError } from "@deepseek-ai/dsh-tools";
import { HarnessError } from "@deepseek-ai/dsh-llm";
import type { ResolvedConfig } from "../config.ts";
import { GitError } from "../errors.ts";
import { GitService, renderStatus } from "../service.ts";

export function createCommitTool(ctx: Context, service: GitService, config: ResolvedConfig)
{
    return defineTool
    ({
        name: "git_commit",
        description: "Commit only explicitly listed changed files on a non-protected local branch. Requires user approval of the message and changes. The index must initially contain no staged changes. Never retry a denied, cancelled or failed commit without a new user instruction.",
        parameters: {
            message: {
                type: "string",
                required: true,
                description: "Commit message"
            },
            files: {
                type: "array",
                items: { type: "string" },
                required: true,
                description: "Exact repository-relative changed file paths; no directories or glob patterns"
            }
        },

        output: {
            schema: { type: "string" },
            render: (_args, value) => [{ type: "text", text: value }]
        },

        async execute(args, exec)
        {
            const agent = exec.agent;

            if (!agent)
                throw new ToolContextUnavailableError("git_commit requires an owning agent session");

            const assertWritable = () =>
            {
                if (ctx.sandboxPolicy.resolve({ session: agent.session }).mode === "read-only")
                    throw new GitError("GIT_SANDBOX_READ_ONLY", "Commits are forbidden in read-only mode.");
            };

            try
            {
                assertWritable();

                const cwd = await ctx.workingDirectory.ensure(agent, exec.signal);
                const result = await service.commit(cwd, args, async reason =>
                {
                    const approval = ctx.get("approval");

                    if (!approval)
                        return "unavailable";

                    const outcome = await approval.request({
                        agent,
                        toolName: "git_commit",
                        callId: exec.callId,
                        reason,
                        signal: exec.signal
                    });

                    if (outcome === "allowed-once")
                    {
                        assertWritable();

                        const currentCwd = await ctx.workingDirectory.ensure(agent, exec.signal);

                        if (currentCwd !== cwd)
                            throw new GitError("GIT_STALE_STATE", "Session directory changed while waiting for approval.");
                    }

                    return outcome;
                }, exec.signal, assertWritable, async (argv, signal) =>
                {
                    const currentCwd = await ctx.workingDirectory.ensure(agent, signal);

                    if (currentCwd !== cwd)
                        throw new GitError("GIT_STALE_STATE", "Session directory changed before executing Git.");

                    const policy = ctx.sandboxPolicy.resolve({ session: agent.session });

                    if (policy.mode === "read-only")
                        throw new GitError("GIT_SANDBOX_READ_ONLY", "Commits are forbidden in read-only mode.");

                    if (policy.mode === "danger-full-access")
                        return argv;

                    const confined = await ctx.sandbox.confine(
                        argv,
                        { ...policy, mode: "workspace-write" },
                        signal
                    );

                    return confined.argv;
                });

                return renderStatus(result, config.maxOutputChars);
            }
            catch (error)
            {
                if (error instanceof GitError)
                {
                    const failure = new HarnessError(error.message, error.code, { cause: error });
                    failure.name = error.name;
                    throw failure;
                }

                throw error;
            }
        }
    });
}
