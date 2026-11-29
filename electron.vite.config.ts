import { defineConfig } from "electron-vite";
import { resolve } from "node:path";

export default defineConfig({
    main: {
        build: {
            rollupOptions: {
                input: {
                    index: resolve("electron/main/index.ts")
                },
                output: {
                    format: "es",
                    entryFileNames: "[name].mjs"
                }
            }
        }
    },

    preload: {
        build: {
            rollupOptions: {
                input: {
                    index: resolve("electron/preload/index.ts")
                },
                output: {
                    format: "cjs",
                    entryFileNames: "[name].cjs"
                }
            }
        }
    },

    renderer: {
        root: resolve("electron/renderer"),
        build: {
            rollupOptions: {
                input: {
                    index: resolve("electron/renderer/index.html")
                }
            }
        }
    }
});