import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import type { AgentState, BackendMessage, BackendRequest, ChatResult } from "../shared/ipc.ts";

export class BackendClient {
    private child: ChildProcess;
    private currentState: AgentState = "starting";
    private nextId = 0;
    private pending?: {
        id: number;
        resolve: (result: ChatResult) => void;
        reject: (error: Error) => void;
    };
    private closed: Promise<void>;

    constructor(projectRoot: string) {
        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;
        this.child = spawn("node", [resolve(projectRoot, "electron/backend/index.ts")], {
            cwd: projectRoot,
            env,
            stdio: ["ignore", "inherit", "inherit", "ipc"],
            windowsHide: true
        });
        this.closed = new Promise((done) => {
            this.child.once("close", (code, signal) => {
                console.log("[Main] Backend closed:", code, signal);
                this.fail();
                done();
            });
        });
        this.child.on("error", (error) => {
            console.error("[Main] Backend:", error);
            this.fail();
        });
        this.child.on("message", (message: BackendMessage) => this.receive(message));
    }

    get state(): AgentState { return this.currentState; }

    private fail(): void {
        if (this.currentState !== "stopping") this.currentState = "error";
        this.pending?.reject(new Error("Backend недоступен. Проверь терминал."));
        this.pending = undefined;
    }

    private receive(message: BackendMessage): void {
        if (!message || typeof message !== "object" || this.currentState === "stopping") return;
        if (message.type === "ready") {
            if (this.currentState === "starting") this.currentState = "idle";
        } else if (message.type === "fatal") {
            this.fail();
        } else if (message.type === "result" || message.type === "error") {
            const pending = this.pending;
            if (!pending || pending.id !== message.id) return;
            this.pending = undefined;
            this.currentState = "idle";
            if (message.type === "result") pending.resolve(message.result);
            else pending.reject(new Error("Запрос завершился ошибкой. Проверь терминал."));
        }
    }

    run(prompt: string): Promise<ChatResult> {
        if (this.currentState !== "idle" || !this.child.connected) {
            return Promise.reject(new Error("Backend не готов или уже занят."));
        }
        const id = ++this.nextId;
        this.currentState = "running";
        return new Promise((resolveResult, reject) => {
            this.pending = { id, resolve: resolveResult, reject };
            const message: BackendRequest = { type: "run", id, prompt };
            try {
                this.child.send(message, (error) => { if (error) this.fail(); });
            } catch (error) {
                console.error("[Main] IPC:", error);
                this.fail();
            }
        });
    }

    async close(): Promise<void> {
        this.currentState = "stopping";
        this.pending?.reject(new Error("Приложение закрывается."));
        this.pending = undefined;
        if (this.child.connected) {
            const message: BackendRequest = { type: "shutdown" };
            try { this.child.send(message, (error) => { if (error) console.error(error); }); }
            catch (error) { console.error(error); }
        }
        // Give the SDK time to close DSH; killing Backend is only a fallback.
        const timer = setTimeout(() => { this.child.kill(); }, 15000);
        try { await this.closed; }
        finally { clearTimeout(timer); }
    }
}
