export type AgentState = "starting" | "idle" | "running" | "error" | "stopping";

export interface ChatResult {
    text: string;
    finishReason: string;
    eventCount: number;
    durationMs: number;
}

export type BackendRequest =
    | { type: "run"; id: number; prompt: string }
    | { type: "shutdown" };

export type BackendMessage =
    | { type: "ready" }
    | { type: "result"; id: number; result: ChatResult }
    | { type: "error"; id: number }
    | { type: "fatal" };

export interface HarnessAPI {
    status(): Promise<AgentState>;
    send(prompt: string): Promise<ChatResult>;
    openLink(url: string): Promise<void>;
}

export const MAX_PROMPT_LENGTH = 200_000;
