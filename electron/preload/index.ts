import { contextBridge, ipcRenderer } from "electron";
import type { HarnessAPI } from "../shared/ipc.ts";

const api: HarnessAPI = {
    status: () => ipcRenderer.invoke("harness:status"),
    chooseDirectory: () => ipcRenderer.invoke("harness:choose-directory"),
    start: (workingDirectory) => ipcRenderer.invoke("harness:start", workingDirectory),
    send: (prompt) => ipcRenderer.invoke("harness:send", prompt),
    openLink: (url) => ipcRenderer.invoke("harness:open-link", url)
};

contextBridge.exposeInMainWorld("harness", api);
