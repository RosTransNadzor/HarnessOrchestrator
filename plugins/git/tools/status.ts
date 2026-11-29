import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-working-directory";
import { defineTool, ToolContextUnavailableError } from "@deepseek-ai/dsh-tools";
import { HarnessError } from "@deepseek-ai/dsh-llm";
import type { ResolvedConfig } from "../config.ts";
import { GitError } from "../errors.ts";
import { GitService, renderStatus } from "../service.ts";

export function createStatusTool(ctx: Context, service: GitService, config: ResolvedConfig) 
{
    return defineTool
    ({
        name: "git_status",
        description: "Inspect the local Git repository in the current session directory. Default status reports branch, HEAD, protected branch flag and changes; branches lists local and locally known remote-tracking branches (no network). No Git mutations. Nested submodule worktree dirtiness is not inspected. If Git or a repository is missing, ask the user to set it up; do not initialize it.",
        parameters: {
            mode: { 
                type: "string", 
                enum: ["status", "branches"], 
                description: "status (default) or branches" 
            }
        },

        output: {
            schema: { type: "string" },
            render: (_args, value) => [{ type: "text", text: value }]
        },

        async execute(args, exec) 
        {
            if (!exec.agent) 
                throw new ToolContextUnavailableError("git_status requires an owning agent session");
            try 
            {
                const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal);
                const value = args.mode === "branches"
                    ? await service.getBranches(cwd, exec.signal)
                    : await service.getStatus(cwd, exec.signal);
                return renderStatus(value, config.maxOutputChars);
            } 
            catch (error) 
            {
                if (error instanceof GitError) {
                    const failure = new HarnessError(error.message, error.code, { cause: error });
                    failure.name = error.name;
                    throw failure;
                }

                throw error;
            }
        }
    });
}
