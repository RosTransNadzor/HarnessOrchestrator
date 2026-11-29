import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-subprocess";
import type {} from "@deepseek-ai/dsh-working-directory";
import { resolveConfig, type Config } from "./config.ts";
import { GitExecutor } from "./executor.ts";
import { GitService } from "./service.ts";
import { createStatusTool } from "./tools/status.ts";

export const name = "git";
export const inject = ["tools", "subprocess", "workingDirectory"];

export function apply(ctx: Context, config: Config = {}): void 
{
    const resolved = resolveConfig(config);
    const executor = new GitExecutor(ctx.subprocess, resolved);
    const service = new GitService(executor, resolved);

    if (resolved.tools.status) 
        ctx.tools.register(createStatusTool(ctx, service, resolved));
}
