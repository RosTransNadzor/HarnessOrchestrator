export type AgentState = "not-started" | "starting" | "idle" | "running" | "error" | "stopping";

export interface SessionStatus {
    state: AgentState;
    defaultWorkingDirectory: string;
    workingDirectory: string | null;
}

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
    status(): Promise<SessionStatus>;
    chooseDirectory(): Promise<string | null>;
    start(workingDirectory?: string): Promise<string>;
    send(prompt: string): Promise<ChatResult>;
    openLink(url: string): Promise<void>;
}

export const MAX_PROMPT_LENGTH = 200_000;
