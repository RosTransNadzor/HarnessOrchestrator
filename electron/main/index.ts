import { app, BrowserWindow, ipcMain, shell } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import { fileURLToPath } from "node:url";
import { BackendClient } from "./backend-client.ts";
import { MAX_PROMPT_LENGTH } from "../shared/ipc.ts";

let mainWindow: BrowserWindow | null = null;
let backend: BackendClient | undefined;
let quitting = false;
let canQuit = false;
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

ipcMain.handle("harness:status", (event) => {
    verifySender(event);
    return backend?.state ?? "starting";
});

ipcMain.handle("harness:send", (event, prompt: unknown) => {
    verifySender(event);
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > MAX_PROMPT_LENGTH) {
        throw new Error("Некорректное сообщение.");
    }
    if (!backend) throw new Error("Backend ещё не запущен.");
    return backend.run(prompt);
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
    backend = new BackendClient(app.getAppPath());
    await createWindow();
}).catch((error) => {
    console.error("[Main] Startup:", error);
    app.quit();
});

app.on("window-all-closed", () => app.quit());
app.on("before-quit", (event) => {
    if (canQuit || !backend) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void backend.close().catch(console.error).finally(() => {
        canQuit = true;
        app.quit();
    });
});
