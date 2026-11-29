export type ApprovalDecision = "allowed-once" | "rejected" | "cancelled";
export interface ApprovalRequest
{
    id: string;
    sessionId: string;
    toolName: string;
    callId?: string;
    reason?: string;
}
export type ApprovalHandler = (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalDecision>;

export class HarnessService
{
    private handler?: ApprovalHandler;
    private nextId = 0;

    constructor(_root: string)
    {
    }

    setApprovalHandler(handler?: ApprovalHandler): void
    {
        this.handler = handler;
    }

    async start(_directory?: string): Promise<void>
    {
    }

    async run(prompt: string)
    {
        const request = () => ({
            id: String(++this.nextId),
            sessionId: "test-session",
            toolName: "mock-tool",
            callId: "call",
            reason: "test"
        });
        const controller = new AbortController();
        const handler = this.handler!;
        let result: ApprovalDecision[];

        if (prompt === "abort")
        {
            const pending = handler(request(), controller.signal);
            setTimeout(() => controller.abort(), 500);
            result = [await pending];
        }
        else if (prompt === "multiple")
        {
            result = await Promise.all([
                handler(request(), controller.signal),
                handler(request(), controller.signal)
            ]);
        }
        else
        {
            result = [await handler(request(), controller.signal)];
        }

        return { finalResponse: result.join(","), finishReason: "completed", events: [] };
    }

    async close(): Promise<void>
    {
    }
}
