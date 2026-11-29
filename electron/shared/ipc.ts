import type { ApprovalDecision, ApprovalRequest } from "../../core/harness-service.ts";

export type AgentState = "not-started" | "starting" | "idle" | "running" | "error" | "stopping";

export interface PendingApproval
{
    request: ApprovalRequest;
    responding: boolean;
}

export interface ApprovalSnapshot
{
    revision: number;
    pending: PendingApproval[];
}

export interface SessionStatus
{
    state: AgentState;
    defaultWorkingDirectory: string;
    workingDirectory: string | null;
    approvals: ApprovalSnapshot;
}

export interface ChatResult {
    text: string;
    finishReason: string;
    eventCount: number;
    durationMs: number;
}

export type BackendRequest =
    | { type: "run"; id: number; prompt: string }
    | { type: "approval:decision"; id: string; decision: ApprovalDecision }
    | { type: "shutdown" };

export type BackendMessage =
    | { type: "ready" }
    | { type: "result"; id: number; result: ChatResult }
    | { type: "error"; id: number }
    | { type: "approval:request"; request: ApprovalRequest }
    | { type: "approval:closed"; id: string }
    | { type: "fatal" };

export interface HarnessAPI
{
    status(): Promise<SessionStatus>;
    chooseDirectory(): Promise<string | null>;
    start(workingDirectory?: string): Promise<string>;
    send(prompt: string): Promise<ChatResult>;
    respondApproval(id: string, decision: ApprovalDecision): Promise<void>;
    onApprovals(listener: (snapshot: ApprovalSnapshot) => void): () => void;
    openLink(url: string): Promise<void>;
}

export function isApprovalDecision(value: unknown): value is ApprovalDecision
{
    return value === "allowed-once" || value === "rejected" || value === "cancelled";
}

export const MAX_PROMPT_LENGTH = 200_000;
