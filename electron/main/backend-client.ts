import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import type { ApprovalDecision } from "../../core/harness-service.ts";
import type { AgentState, BackendMessage, BackendRequest, ChatResult, PendingApproval } from "../shared/ipc.ts";

export class BackendClient
{
    private child: ChildProcess;
    private currentState: AgentState = "starting";
    private nextId = 0;
    private pending?: {
        id: number;
        resolve: (result: ChatResult) => void;
        reject: (error: Error) => void;
    };
    private closed: Promise<void>;
    private startup: Promise<void>;
    private resolveStartup!: () => void;
    private rejectStartup!: (error: Error) => void;
    private closePromise?: Promise<void>;
    private backendShuttingDown = false;
    private readonly approvals = new Map<string, PendingApproval>();
    private readonly onApprovalsChanged: () => void;

    constructor(
        projectRoot: string,
        workingDirectory: string | undefined,
        onApprovalsChanged: () => void
    )
    {
        this.onApprovalsChanged = onApprovalsChanged;

        this.startup = new Promise((resolve, reject) =>
        {
            this.resolveStartup = resolve;
            this.rejectStartup = reject;
        });

        const env = { ...process.env };
        delete env.ELECTRON_RUN_AS_NODE;

        const args = [resolve(projectRoot, "electron/backend/index.ts")];
        if (workingDirectory !== undefined)
            args.push(workingDirectory);

        this.child = spawn("node", args, {
            cwd: projectRoot,
            env,
            stdio: ["ignore", "inherit", "inherit", "ipc"],
            windowsHide: true
        });
        this.closed = new Promise((done) =>
        {
            this.child.once("close", (code, signal) =>
            {
                console.log("[Main] Backend closed:", code, signal);
                this.fail();
                done();
            });
        });
        this.child.on("error", (error) =>
        {
            console.error("[Main] Backend:", error);
            this.fail();
        });
        this.child.on("message", (message: BackendMessage) => this.receive(message));
        this.child.once("disconnect", () => this.fail());
    }

    get state(): AgentState { return this.currentState; }

    waitUntilReady(): Promise<void> { return this.startup; }

    get pendingApprovals(): PendingApproval[]
    {
        return Array.from(this.approvals.values());
    }

    private clearApprovals(): void
    {
        if (this.approvals.size === 0)
            return;

        this.approvals.clear();
        this.onApprovalsChanged();
    }

    private fail(): void
    {
        if (this.currentState === "starting")
            this.rejectStartup(new Error("Не удалось запустить Harness. Подробности в терминале."));

        if (this.currentState !== "stopping")
            this.currentState = "error";

        this.clearApprovals();
        this.pending?.reject(new Error("Backend недоступен. Проверь терминал."));
        this.pending = undefined;
    }

    private receive(message: BackendMessage): void
    {
        if (!message || typeof message !== "object" ||
            this.currentState === "stopping" || this.currentState === "error")
            return;

        if (message.type === "approval:request")
        {
            const request = message.request;

            if (!this.approvals.has(request.id))
            {
                this.approvals.set(request.id, { request, responding: false });
                this.onApprovalsChanged();
            }
        }
        else if (message.type === "approval:closed")
        {
            if (this.approvals.delete(message.id))
                this.onApprovalsChanged();
        }
        else if (message.type === "ready")
        {
            if (this.currentState === "starting")
            {
                this.currentState = "idle";
                this.resolveStartup();
            }
        }
        else if (message.type === "fatal")
        {
            this.backendShuttingDown = true;
            this.fail();
        }
        else if (message.type === "result" || message.type === "error")
        {
            const pending = this.pending;

            if (!pending || pending.id !== message.id)
                return;

            this.pending = undefined;
            this.currentState = "idle";
            this.clearApprovals();

            if (message.type === "result")
                pending.resolve(message.result);
            else
                pending.reject(new Error("Запрос завершился ошибкой. Проверь терминал."));
        }
    }

    respondApproval(id: string, decision: ApprovalDecision): Promise<void>
    {
        const pending = this.approvals.get(id);

        if (!pending || pending.responding || !this.child.connected ||
            this.currentState === "stopping" || this.currentState === "error")
            return Promise.reject(new Error("Запрос подтверждения уже недоступен."));

        this.approvals.set(id, { request: pending.request, responding: true });
        this.onApprovalsChanged();

        const message: BackendRequest = { type: "approval:decision", id, decision };

        return new Promise<void>((resolve, reject) =>
        {
            try
            {
                this.child.send(message, (error) =>
                {
                    if (error)
                    {
                        this.fail();
                        void this.close();
                        reject(error);
                    }
                    else
                        resolve();
                });
            }
            catch (error)
            {
                this.fail();
                void this.close();
                reject(error);
            }
        });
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

    close(): Promise<void> {
        return this.closePromise ??= this.closeInternal();
    }

    private async closeInternal(): Promise<void>
    {
        if (this.currentState === "starting")
            this.rejectStartup(new Error("Запуск отменён: приложение закрывается."));

        this.currentState = "stopping";
        this.clearApprovals();
        this.pending?.reject(new Error("Приложение закрывается."));
        this.pending = undefined;

        if (this.child.connected && !this.backendShuttingDown)
        {
            const message: BackendRequest = { type: "shutdown" };

            try
            {
                this.child.send(message, (error) =>
                {
                    if (error)
                        console.error(error);
                });
            }
            catch (error)
            {
                console.error(error);
            }
        }

        // Give the SDK time to close DSH; killing Backend is only a fallback.
        const timer = setTimeout(() => this.child.kill(), 15000);

        try
        {
            await this.closed;
        }
        finally
        {
            clearTimeout(timer);
        }
    }
}
