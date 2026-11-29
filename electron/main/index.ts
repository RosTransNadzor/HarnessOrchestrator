import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import { fileURLToPath } from "node:url";
import { isAbsolute, resolve } from "node:path";
import { stat } from "node:fs/promises";
import type { ApprovalSnapshot, SessionStatus } from "../shared/ipc.ts";
import { BackendClient } from "./backend-client.ts";
import { isApprovalDecision, MAX_PROMPT_LENGTH } from "../shared/ipc.ts";

let mainWindow: BrowserWindow | null = null;
let backend: BackendClient | undefined;
let quitting = false;
let canQuit = false;
let startInProgress = false;
let choosingDirectory = false;
let selectedDirectory: string | null = null;
let activeWorkingDirectory: string | null = null;
let startupFailed = false;
let approvalRevision = 0;

function approvalSnapshot(): ApprovalSnapshot
{
    return {
        revision: approvalRevision,
        pending: backend?.pendingApprovals ?? []
    };
}

function publishApprovals(): void
{
    approvalRevision++;

    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed())
        return;

    if (mainWindow.webContents.mainFrame.url === expectedURL)
    {
        try
        {
            mainWindow.webContents.send("harness:approvals", approvalSnapshot());
        }
        catch (error)
        {
            console.error("[Main] Approval IPC:", error);
        }
    }
}

function defaultWorkingDirectory(): string {
    return resolve(app.getAppPath(), "workspace");
}
const rendererFile = new URL("../renderer/index.html", import.meta.url);
const rendererURL = process.env.ELECTRON_RENDERER_URL;
const expectedURL = rendererURL ? new URL(rendererURL).href : rendererFile.href;

function verifySender(event: IpcMainInvokeEvent): void {
    const frame = event.senderFrame;
    if (!mainWindow || mainWindow.isDestroyed() || !frame ||
        event.sender !== mainWindow.webContents || frame !== event.sender.mainFrame ||
        frame.url !== expectedURL) {
        throw new Error("IPC sender rejected");
    }
}

ipcMain.handle("harness:status", (event): SessionStatus =>
{
    verifySender(event);
    return {
        state: quitting ? "stopping" : startInProgress ? "starting" :
            backend?.state ?? (startupFailed ? "error" : "not-started"),
        defaultWorkingDirectory: defaultWorkingDirectory(),
        workingDirectory: activeWorkingDirectory,
        approvals: approvalSnapshot()
    };
});

ipcMain.handle("harness:choose-directory", async (event): Promise<string | null> => {
    verifySender(event);
    if (!mainWindow || backend || startInProgress || choosingDirectory || quitting) {
        throw new Error("Выбор папки сейчас недоступен.");
    }
    choosingDirectory = true;
    try {
        const result = await dialog.showOpenDialog(mainWindow, {
            title: "Выберите рабочую директорию сессии",
            defaultPath: selectedDirectory ?? defaultWorkingDirectory(),
            properties: ["openDirectory"]
        });
        if (result.canceled || !result.filePaths[0]) return null;
        selectedDirectory = result.filePaths[0];
        return selectedDirectory;
    } finally {
        choosingDirectory = false;
    }
});

ipcMain.handle("harness:start", async (event, workingDirectory: unknown): Promise<string> => {
    verifySender(event);
    if (backend || startInProgress || choosingDirectory || quitting) {
        throw new Error("Сессия уже запущена или запускается.");
    }
    // Only allow the default or a path explicitly chosen in the native dialog.
    if (workingDirectory !== undefined && (typeof workingDirectory !== "string" ||
        !isAbsolute(workingDirectory) || workingDirectory !== selectedDirectory)) {
        throw new Error("Выберите папку через кнопку «Обзор».");
    }
    const directory = workingDirectory ?? defaultWorkingDirectory();
    startInProgress = true;
    startupFailed = false;
    let candidate: BackendClient | undefined;
    try {
        const info = await stat(directory).catch(() => null);
        if (!info?.isDirectory()) {
            throw new Error("Рабочая директория не существует или недоступна.");
        }
        if (quitting) throw new Error("Приложение закрывается.");
        candidate = new BackendClient(app.getAppPath(), workingDirectory, publishApprovals);
        backend = candidate;
        await candidate.waitUntilReady();
        if (quitting || candidate.state !== "idle") {
            throw new Error("Backend недоступен. Проверь терминал.");
        }
        activeWorkingDirectory = directory;
        return directory;
    } catch (error) {
        startupFailed = true;
        if (candidate) {
            await candidate.close().catch(console.error);
            if (backend === candidate) backend = undefined;
        }
        throw error;
    } finally {
        startInProgress = false;
    }
});

ipcMain.handle("harness:send", (event, prompt: unknown) => {
    verifySender(event);
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > MAX_PROMPT_LENGTH) {
        throw new Error("Некорректное сообщение.");
    }
    if (!backend || !activeWorkingDirectory || startInProgress || quitting) throw new Error("Сессия ещё не запущена или закрывается.");
    return backend.run(prompt);
});

ipcMain.handle("harness:approval-decision", (event, id: unknown, decision: unknown) =>
{
    verifySender(event);

    if (typeof id !== "string" || !id || !isApprovalDecision(decision))
        throw new Error("Некорректное решение подтверждения.");

    if (!backend || quitting)
        throw new Error("Запрос подтверждения уже недоступен.");

    return backend.respondApproval(id, decision);
});

ipcMain.handle("harness:open-link", async (event, value: unknown) => {
    verifySender(event);
    if (typeof value !== "string" || value.length > 4096) throw new Error("Invalid URL");
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
        throw new Error("URL rejected");
    }
    await shell.openExternal(url.href);
});

async function createWindow(): Promise<void> {
    mainWindow = new BrowserWindow({
        width: 1200, height: 800, minWidth: 600, minHeight: 500,
        title: "Harness Studio", backgroundColor: "#282a36", show: true,
        webPreferences: {
            preload: fileURLToPath(new URL("../preload/index.cjs", import.meta.url)),
            nodeIntegration: false, contextIsolation: true, sandbox: true
        }
    });
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());
    mainWindow.on("closed", () => { mainWindow = null; });
    if (rendererURL) await mainWindow.loadURL(rendererURL);
    else await mainWindow.loadFile(fileURLToPath(rendererFile));
}

app.whenReady().then(async () => {
    console.log("[Main] Electron ready");
    await createWindow();
}).catch((error) => {
    console.error("[Main] Startup:", error);
    app.quit();
});

app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
    if (canQuit) return;
    if (!backend) { quitting = true; return; }
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void backend.close().catch(console.error).finally(() => {
        canQuit = true;
        app.quit();
    });
});
