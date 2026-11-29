import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-working-directory";
import { defineTool, ToolContextUnavailableError } from "@deepseek-ai/dsh-tools";
import { HarnessError } from "@deepseek-ai/dsh-llm";
import type { ResolvedConfig } from "../config.ts";
import { GitError } from "../errors.ts";
import { GitService, renderHistory } from "../service.ts";

export function createHistoryTool(ctx: Context, service: GitService, config: ResolvedConfig)
{
    return defineTool
    ({
        name: "git_history",
        description: "Inspect local Git history. Log lists commits; commit shows metadata and patch; file reads a historical file; blame attributes lines to commits. No ref means HEAD, except blame uses the current working tree. No network or mutations.",

        parameters: {
            mode: {
                type: "string",
                enum: ["log", "commit", "file", "blame"],
                description: "History operation; defaults to log"
            },
            ref: {
                type: "string",
                description: "Branch, tag or commit revision"
            },
            path: {
                type: "string",
                description: "Repository-relative path; optional for log, required for file/blame, not allowed for commit"
            },
            limit: {
                type: "integer",
                description: `Log only: number of commits (default ${Math.min(10, config.maxHistoryEntries)}, maximum ${config.maxHistoryEntries})`
            },
            start_line: {
                type: "integer",
                description: "Blame only: first line, inclusive"
            },
            end_line: {
                type: "integer",
                description: "Blame only: last line, inclusive"
            }
        },

        output: {
            schema: { type: "string" },
            render: (_args, value) => [{ type: "text", text: value }]
        },

        async execute(args, exec)
        {
            if (!exec.agent)
                throw new ToolContextUnavailableError("git_history requires an owning agent session");

            try
            {
                const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal);
                const history = await service.getHistory(cwd, args, exec.signal);

                return renderHistory(history, config.maxOutputChars);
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
