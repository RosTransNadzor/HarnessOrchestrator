import { contextBridge, ipcRenderer } from "electron";
import type { HarnessAPI } from "../shared/ipc.ts";

const api: HarnessAPI = {
    status: () => ipcRenderer.invoke("harness:status"),
    send: (prompt) => ipcRenderer.invoke("harness:send", prompt),
    openLink: (url) => ipcRenderer.invoke("harness:open-link", url)
};

contextBridge.exposeInMainWorld("harness", api);
