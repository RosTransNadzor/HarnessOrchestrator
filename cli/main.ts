import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { resolve } from "node:path";

const enablePwsh = process.env.ENABLE_PWSH === "true";
const enableFs = process.env.ENABLE_FS == "true";
const enableWeb = process.env.ENABLE_WEB === "true";

const harness = new DeepSeekHarness({
    profile: "sdk-minimal",

    initializeTimeoutMs: 30000,
    dshHome: resolve(".dsh"),

    patches: [
        resolve("patch/cordis.patch.yml"),
        resolve("patch/disable.patch.yml"),
        ...(enableFs ? [resolve("patch/filesystem.patch.yml")] : []),
        ...(enablePwsh ? [resolve("patch/pwsh.patch.yml")] : []),
        ...(enableWeb ? [resolve("patch/web.patch.yml")] : []),
    ],

    cwd: resolve("workspace"),
    processCwd: resolve("workspace"),

    provider: "polza",
    model: "deepseek/deepseek-v4-flash"
});

const terminal = createInterface({
    input: stdin,
    output: stdout
});

try {
    await harness.start();

    console.log("Harness started.");
    console.log("Type /exit to stop.\n");

    const session = harness.session();

    while (true) {
        const prompt = await terminal.question("You > ");

        if (prompt.trim() === "/exit") {
            break;
        }

        if (!prompt.trim()) {
            continue;
        }

        const result = await session.run(prompt);

        for (const event of result.events) {
            if (
                event.type === "tool/call" ||
                event.type === "tool/result"
            ) {
                console.log(
                    `[${event.type}]`,
                    JSON.stringify(event.data)
                );
            }
        }

        console.log(
            `Agent > ${result.finalResponse}\n`
        );
    }
} catch (error) {
    console.error(error);
    process.exitCode = 1;
} finally {
    terminal.close();
    await harness.close();
}