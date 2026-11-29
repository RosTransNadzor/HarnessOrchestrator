import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-working-directory";
import { defineTool, ToolContextUnavailableError } from "@deepseek-ai/dsh-tools";
import { HarnessError } from "@deepseek-ai/dsh-llm";
import type { ResolvedConfig } from "../config.ts";
import { GitError } from "../errors.ts";
import { GitService, renderDiff } from "../service.ts";

export function createDiffTool(ctx: Context, service: GitService, config: ResolvedConfig)
{
    return defineTool
    ({
        name: "git_diff",
        description: "Compare local Git changes without modifying the repository. Default compares the working tree with the index; staged compares the index with HEAD (or base). Base alone compares its commit with the working tree; base and target compare commits. Untracked files are not included. No network.",

        parameters: {
            base: {
                type: "string",
                description: "Base branch, tag or commit"
            },
            target: {
                type: "string",
                description: "Target revision; requires base and cannot be combined with staged"
            },
            path: {
                type: "string",
                description: "Literal repository-relative file or directory path"
            },
            staged: {
                type: "boolean",
                description: "Compare the index instead of the working tree"
            },
            merge_base: {
                type: "boolean",
                description: "Compare the common ancestor with target; requires base and target"
            },
            format: {
                type: "string",
                enum: ["patch", "stat", "name_status"],
                description: "Full patch (default), summary statistics or changed paths"
            }
        },

        output: {
            schema: { type: "string" },
            render: (_args, value) => [{ type: "text", text: value }]
        },

        async execute(args, exec)
        {
            if (!exec.agent)
                throw new ToolContextUnavailableError("git_diff requires an owning agent session");

            try
            {
                const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal);
                const diff = await service.getDiff(cwd, args, exec.signal);

                return renderDiff(diff, config.maxOutputChars);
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
