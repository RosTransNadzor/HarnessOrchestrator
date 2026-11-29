import type { ApprovalDecision, ApprovalHandler, ApprovalRequest } from "../../core/harness-service.ts";
import type { BackendMessage } from "../shared/ipc.ts";

interface PendingRequest
{
    signal: AbortSignal;
    abort: () => void;
    resolve: (decision: ApprovalDecision) => void;
}

export class ApprovalBroker
{
    private readonly pending = new Map<string, PendingRequest>();
    private closed = false;
    private readonly send: (message: BackendMessage) => void;

    constructor(send: (message: BackendMessage) => void)
    {
        this.send = send;
    }

    readonly handle: ApprovalHandler = (request, signal) =>
    {
        if (this.closed || signal.aborted || this.pending.has(request.id))
            return Promise.resolve("cancelled");

        return new Promise<ApprovalDecision>((resolve) =>
        {
            const abort = () => this.finish(request.id, "cancelled");

            this.pending.set(request.id, { signal, abort, resolve });
            signal.addEventListener("abort", abort, { once: true });

            const publicRequest: ApprovalRequest = {
                id: request.id,
                sessionId: request.sessionId,
                toolName: request.toolName,
                ...(request.callId !== undefined ? { callId: request.callId } : {}),
                ...(request.reason !== undefined ? { reason: request.reason } : {})
            };

            try
            {
                this.send({ type: "approval:request", request: publicRequest });
            }
            catch
            {
                this.finish(request.id, "cancelled");
            }
        });
    };

    finish(id: string, decision: ApprovalDecision): boolean
    {
        const request = this.pending.get(id);

        if (!request)
            return false;

        this.pending.delete(id);
        request.signal.removeEventListener("abort", request.abort);
        request.resolve(request.signal.aborted ? "cancelled" : decision);

        try
        {
            this.send({ type: "approval:closed", id });
        }
        catch
        {
            // The decision is already settled even if the IPC connection is lost.
        }

        return true;
    }

    cancelAll(): void
    {
        for (const id of this.pending.keys())
            this.finish(id, "cancelled");
    }

    close(): void
    {
        this.closed = true;
        this.cancelAll();
    }
}
