import type { Context } from "@deepseek-ai/cordis";
import { randomNumberTool } from "./tool.ts";

export const name = "random-plugin";

export const inject = ["tools"];

export function apply(ctx: Context) 
{
    ctx.tools.register(randomNumberTool);
}