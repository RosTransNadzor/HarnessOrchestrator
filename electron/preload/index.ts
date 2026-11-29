import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";
import type { ApprovalSnapshot, HarnessAPI } from "../shared/ipc.ts";

const api: HarnessAPI =
{
    status: () => ipcRenderer.invoke("harness:status"),
    chooseDirectory: () => ipcRenderer.invoke("harness:choose-directory"),
    start: (workingDirectory) => ipcRenderer.invoke("harness:start", workingDirectory),
    send: (prompt) => ipcRenderer.invoke("harness:send", prompt),
    respondApproval: (id, decision) => ipcRenderer.invoke("harness:approval-decision", id, decision),
    onApprovals: (listener) =>
    {
        const handler = (_event: IpcRendererEvent, snapshot: ApprovalSnapshot) => listener(snapshot);

        ipcRenderer.on("harness:approvals", handler);

        return () =>
        {
            ipcRenderer.removeListener("harness:approvals", handler);
        };
    },
    openLink: (url) => ipcRenderer.invoke("harness:open-link", url)
};

contextBridge.exposeInMainWorld("harness", api);
