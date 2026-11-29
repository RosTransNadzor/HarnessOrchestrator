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

export function createBranchTool(ctx: Context, service: GitService, config: ResolvedConfig)
{
    return defineTool
    ({
        name: "git_branch",
        description: "Create and switch to a local branch, switch to an existing local branch, or checkout a historical commit in detached HEAD. Every change requires explicit user approval. A dirty tree blocks switching revisions; creating a new branch at the current HEAD preserves changes. Never retry a rejected or cancelled approval without a new user instruction.",
        parameters: {
            action: {
                type: "string",
                enum: ["create", "switch", "checkout"],
                required: true,
                description: "Create and switch, switch branch, or checkout commit"
            },
            target: {
                type: "string",
                required: true,
                description: "Local branch name for create/switch; commit revision for checkout"
            },
            from: {
                type: "string",
                description: "Optional starting revision for create only; defaults to current HEAD"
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
                throw new ToolContextUnavailableError("git_branch requires an owning agent session");

            const assertWritable = () =>
            {
                if (ctx.sandboxPolicy.resolve({ session: agent.session }).mode === "read-only")
                    throw new GitError("GIT_SANDBOX_READ_ONLY", "Branch changes are forbidden in read-only mode.");
            };

            try
            {
                assertWritable();

                const cwd = await ctx.workingDirectory.ensure(agent, exec.signal);
                const result = await service.changeBranch(cwd, args, async reason =>
                {
                    const approval = ctx.get("approval");

                    if (!approval)
                        return "unavailable";

                    const outcome = await approval.request({
                        agent,
                        toolName: "git_branch",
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
                        throw new GitError("GIT_SANDBOX_READ_ONLY", "Branch changes are forbidden in read-only mode.");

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
