export interface Config {
    executable?: string;
    timeoutMs?: number;
    maxOutputChars?: number;
    protectedBranches?: string[];
    tools?: { status?: boolean };
}

export interface ResolvedConfig 
{
    executable: string;
    timeoutMs: number;
    maxOutputChars: number;
    protectedBranches: readonly string[];
    tools: { status: boolean };
}

export function resolveConfig(config: Config = {}): ResolvedConfig 
{
    const result = {
        executable: config.executable ?? "git",
        timeoutMs: config.timeoutMs ?? 30000,
        maxOutputChars: config.maxOutputChars ?? 30000,
        protectedBranches: config.protectedBranches ?? ["main", "master"],
        tools: { status: config.tools?.status ?? true }
    };

    if (typeof result.executable !== "string" || 
        !result.executable.trim() 
        || result.executable.includes("\0")) 
    {
        throw new Error("git: executable must be a non-empty string");
    }

    if (!Number.isInteger(result.timeoutMs) 
        || result.timeoutMs < 1 
        || result.timeoutMs > 300000) 
    {
        throw new Error("git: timeoutMs must be between 1 and 300000");
    }

    if (!Number.isInteger(result.maxOutputChars) 
        || result.maxOutputChars < 1000 
        || result.maxOutputChars > 1000000) 
    {
        throw new Error("git: maxOutputChars must be between 1000 and 1000000");
    }

    if (!Array.isArray(result.protectedBranches) 
        || result.protectedBranches.some(v => typeof v !== "string" 
        || !v.trim())) 
    {
        throw new Error("git: protectedBranches must contain non-empty names");
    }
    if (typeof result.tools.status !== "boolean") 
        throw new Error("git: tools.status must be boolean");

    return result;
}
