import type { HarnessAPI } from "../shared/ipc.ts";

declare global {
    interface Window { harness?: HarnessAPI; }
}
export {};
