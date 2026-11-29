import { resolve } from "node:path";
import { HarnessService } from "../../core/harness-service.ts";
import { MAX_PROMPT_LENGTH } from "../shared/ipc.ts";
import type { BackendMessage, BackendRequest } from "../shared/ipc.ts";

process.loadEnvFile(resolve(process.cwd(), ".env"));
const service = new HarnessService(process.cwd());
let ready = false;
let busy = false;
let stopping = false;

function send(message: BackendMessage): void {
    if (process.connected && process.send) {
        process.send(message, (error) => {
            if (error) console.error("[Backend] IPC:", error.message);
        });
    }
}

// Main passes an absolute path as a single argument, without a shell.
// No argument means the Core default (workspace).
const workingDirectory = process.argv[2];
const startup = Promise.resolve().then(() => workingDirectory === undefined
    ? service.start()
    : service.start(workingDirectory));

async function shutdown(): Promise<void> {
    if (stopping) return;
    stopping = true;
    ready = false;
    try {
        await startup.catch(() => {});
        await service.close();
        console.log("[Backend] Harness closed");
    } catch (error) {
        console.error("[Backend] Shutdown:", error);
        process.exitCode = 1;
    } finally {
        if (process.connected) process.disconnect?.();
    }
}

async function handle(message: BackendRequest): Promise<void> {
    if (!message || typeof message !== "object") return;
    if (message.type === "shutdown") {
        await shutdown();
        return;
    }
    if (message.type !== "run" || !Number.isSafeInteger(message.id)) return;
    const { id, prompt } = message;
    if (!ready || busy || stopping || typeof prompt !== "string" ||
        !prompt.trim() || prompt.length > MAX_PROMPT_LENGTH) {
        send({ type: "error", id });
        return;
    }
    busy = true;
    const started = performance.now();
    try {
        const result = await service.run(prompt);
        send({ type: "result", id, result: {
            text: result.finalResponse ?? "",
            finishReason: String(result.finishReason),
            eventCount: result.events.length,
            durationMs: Math.round(performance.now() - started)
        }});
    } catch (error) {
        console.error("[Backend] Run:", error);
        send({ type: "error", id });
    } finally {
        busy = false;
    }
}

process.on("message", (message: BackendRequest) => { void handle(message); });
process.once("disconnect", () => { void shutdown(); });
process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });

try {
    await startup;
    if (!stopping) {
        ready = true;
        console.log("[Backend] Harness ready:", process.execPath);
        send({ type: "ready" });
    }
} catch (error) {
    console.error("[Backend] Startup:", error);
    process.exitCode = 1;
    send({ type: "fatal" });
    await shutdown();
}
