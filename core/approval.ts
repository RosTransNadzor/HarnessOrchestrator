import { randomUUID } from "node:crypto";

export type ApprovalDecision = "allowed-once" | "rejected" | "cancelled";

export interface ApprovalRequest
{
    id: string;
    sessionId: string;
    toolName: string;
    callId?: string;
    reason?: string;
}

export type ApprovalHandler = (
    request: ApprovalRequest,
    signal: AbortSignal
) => Promise<ApprovalDecision>;

export class ApprovalBroker
{
    private handler: ApprovalHandler | undefined;
    private readonly pending = new Set<AbortController>();

    setHandler(handler?: ApprovalHandler): void
    {
        this.cancelPending();
        this.handler = handler;
    }

    cancelPending(): void
    {
        for (const controller of this.pending)
            controller.abort();
    }

    async handleRequest(method: string, params: Record<string, unknown>): Promise<unknown>
    {
        if (method !== "approval/request")
            throw new Error(`Unsupported runtime request: ${method}`);

        if (typeof params.sessionId !== "string"
            || !params.sessionId
            || typeof params.toolName !== "string"
            || !params.toolName
            || (params.callId !== undefined && typeof params.callId !== "string")
            || (params.reason !== undefined && typeof params.reason !== "string"))
        {
            throw new Error("Invalid approval request.");
        }

        const handler = this.handler;

        if (!handler)
            throw new Error("Approval handler is unavailable.");

        const request: ApprovalRequest = {
            id: randomUUID(),
            sessionId: params.sessionId,
            toolName: params.toolName,
            ...(params.callId !== undefined ? { callId: params.callId } : {}),
            ...(params.reason !== undefined ? { reason: params.reason } : {})
        };

        const controller = new AbortController();
        this.pending.add(controller);

        let onAbort: (() => void) | undefined;

        try
        {
            const cancelled = new Promise<ApprovalDecision>(resolve =>
            {
                onAbort = () => resolve("cancelled");
                controller.signal.addEventListener("abort", onAbort, { once: true });
            });

            const outcome = await Promise.race([
                cancelled,
                Promise.resolve().then(() => controller.signal.aborted
                    ? "cancelled" as const
                    : handler(request, controller.signal))
            ]);

            if (controller.signal.aborted)
                return { outcome: "cancelled" };

            if (outcome !== "allowed-once"
                && outcome !== "rejected"
                && outcome !== "cancelled")
            {
                throw new Error("Invalid approval decision.");
            }

            return { outcome };
        }
        finally
        {
            if (onAbort)
                controller.signal.removeEventListener("abort", onAbort);

            this.pending.delete(controller);
        }
    }
}
