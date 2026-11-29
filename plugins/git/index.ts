import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-subprocess";
import type {} from "@deepseek-ai/dsh-working-directory";
import { resolveConfig, type Config } from "./config.ts";
import { GitExecutor } from "./executor.ts";
import { GitService } from "./service.ts";
import { createStatusTool } from "./tools/status.ts";
import { createDiffTool } from "./tools/diff.ts";
import { createBranchTool } from "./tools/branch.ts";
import { createCommitTool } from "./tools/commit.ts";
import { createHistoryTool } from "./tools/history.ts";

export const name = "git";
export const inject = ["tools", "subprocess", "workingDirectory", "sandboxPolicy", "sandbox"];

export function apply(ctx: Context, config: Config = {}): void
{
    const resolved = resolveConfig(config);
    const executor = new GitExecutor(ctx.subprocess, resolved);
    const service = new GitService(executor, resolved);

    if (resolved.tools.status)
        ctx.tools.register(createStatusTool(ctx, service, resolved));

    if (resolved.tools.diff)
        ctx.tools.register(createDiffTool(ctx, service, resolved));

    if (resolved.tools.history)
        ctx.tools.register(createHistoryTool(ctx, service, resolved));

    if (resolved.tools.branch)
        ctx.tools.register(createBranchTool(ctx, service, resolved));

    if (resolved.tools.commit)
        ctx.tools.register(createCommitTool(ctx, service, resolved));
}
