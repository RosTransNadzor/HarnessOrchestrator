export interface Config
{
    executable?: string;
    timeoutMs?: number;
    maxOutputChars?: number;
    maxHistoryEntries?: number;
    protectedBranches?: string[];
    tools?:
    {
        status?: boolean;
        diff?: boolean;
        history?: boolean;
        branch?: boolean;
        commit?: boolean;
    };
}

export interface ResolvedConfig
{
    executable: string;
    timeoutMs: number;
    maxOutputChars: number;
    maxHistoryEntries: number;
    protectedBranches: readonly string[];
    tools:
    {
        status: boolean;
        diff: boolean;
        history: boolean;
        branch: boolean;
        commit: boolean;
    };
}

export function resolveConfig(config: Config = {}): ResolvedConfig
{
    const result = {
        executable: config.executable ?? "git",
        timeoutMs: config.timeoutMs ?? 30000,
        maxOutputChars: config.maxOutputChars ?? 30000,
        maxHistoryEntries: config.maxHistoryEntries ?? 50,
        protectedBranches: config.protectedBranches ?? ["main", "master"],
        tools: {
            status: config.tools?.status ?? true,
            diff: config.tools?.diff ?? true,
            history: config.tools?.history ?? true,
            branch: config.tools?.branch ?? false,
            commit: config.tools?.commit ?? false
        }
    };

    if (typeof result.executable !== "string"
        || !result.executable.trim()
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

    if (!Number.isInteger(result.maxHistoryEntries)
        || result.maxHistoryEntries < 1
        || result.maxHistoryEntries > 1000)
    {
        throw new Error("git: maxHistoryEntries must be between 1 and 1000");
    }

    if (!Array.isArray(result.protectedBranches)
        || result.protectedBranches.some(value => typeof value !== "string" || !value.trim()))
    {
        throw new Error("git: protectedBranches must contain non-empty names");
    }

    if (typeof result.tools.status !== "boolean"
        || typeof result.tools.diff !== "boolean"
        || typeof result.tools.history !== "boolean"
        || typeof result.tools.branch !== "boolean"
        || typeof result.tools.commit !== "boolean")
    {
        throw new Error("git: tool switches must be boolean");
    }

    return result;
}
