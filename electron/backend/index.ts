import { resolve } from "node:path";
import { HarnessService } from "../../core/harness-service.ts";
import { isApprovalDecision, MAX_PROMPT_LENGTH } from "../shared/ipc.ts";
import type { BackendMessage, BackendRequest } from "../shared/ipc.ts";
import { ApprovalBroker } from "./approval-broker.ts";

process.loadEnvFile(resolve(process.cwd(), ".env"));

const service = new HarnessService(process.cwd());
let ready = false;
let busy = false;
let stopping = false;

function send(message: BackendMessage): void
{
    if (!process.connected || !process.send)
        throw new Error("Backend IPC disconnected.");

    process.send(message, (error) =>
    {
        if (error)
        {
            console.error("[Backend] IPC:", error.message);
            void shutdown();
        }
    });
}

const approvals = new ApprovalBroker(send);
service.setApprovalHandler(approvals.handle);

const workingDirectory = process.argv[2];
const startup = Promise.resolve().then(() => workingDirectory === undefined
    ? service.start()
    : service.start(workingDirectory));

async function shutdown(): Promise<void>
{
    if (stopping)
        return;

    stopping = true;
    ready = false;
    approvals.close();

    try
    {
        await startup.catch(() => {});
        await service.close();
        console.log("[Backend] Harness closed");
    }
    catch (error)
    {
        console.error("[Backend] Shutdown:", error);
        process.exitCode = 1;
    }
    finally
    {
        if (process.connected)
            process.disconnect?.();
    }
}

async function handle(message: BackendRequest): Promise<void>
{
    if (!message || typeof message !== "object")
        return;

    if (message.type === "shutdown")
    {
        await shutdown();
        return;
    }

    if (message.type === "approval:decision")
    {
        if (!stopping && typeof message.id === "string" && isApprovalDecision(message.decision))
            approvals.finish(message.id, message.decision);

        return;
    }

    if (message.type !== "run" || !Number.isSafeInteger(message.id))
        return;

    const { id, prompt } = message;

    if (!ready || busy || stopping || typeof prompt !== "string" ||
        !prompt.trim() || prompt.length > MAX_PROMPT_LENGTH)
    {
        if (!stopping && process.connected)
            send({ type: "error", id });

        return;
    }

    busy = true;
    const started = performance.now();

    try
    {
        const result = await service.run(prompt);

        approvals.cancelAll();

        if (!stopping && process.connected)
        {
            send({
                type: "result",
                id,
                result: {
                    text: result.finalResponse ?? "",
                    finishReason: String(result.finishReason),
                    eventCount: result.events.length,
                    durationMs: Math.round(performance.now() - started)
                }
            });
        }
    }
    catch (error)
    {
        console.error("[Backend] Run:", error);
        approvals.cancelAll();

        if (!stopping && process.connected)
            send({ type: "error", id });
    }
    finally
    {
        busy = false;
    }
}

process.on("message", (message: BackendRequest) =>
{
    void handle(message).catch((error) =>
    {
        console.error("[Backend] IPC:", error);
        void shutdown();
    });
});
process.once("disconnect", () => void shutdown());
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

try
{
    await startup;

    if (!stopping)
    {
        ready = true;
        console.log("[Backend] Harness ready:", process.execPath);
        send({ type: "ready" });
    }
}
catch (error)
{
    console.error("[Backend] Startup:", error);
    process.exitCode = 1;

    try
    {
        if (process.connected && !stopping)
            send({ type: "fatal" });
    }
    finally
    {
        await shutdown();
    }
}
