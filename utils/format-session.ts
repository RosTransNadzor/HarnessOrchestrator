import {
    readdirSync,
    readFileSync,
    writeFileSync
} from "node:fs";

import { resolve, join } from "node:path";

const root = resolve(".dsh/sessions");

let formatted = 0;
let failed = 0;

function formatDirectory(directory: string) {
    const entries = readdirSync(directory, {
        withFileTypes: true
    });

    for (const entry of entries) {
        const path = join(directory, entry.name);

        if (entry.isDirectory()) {
            formatDirectory(path);
            continue;
        }

        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
            continue;
        }

        try {
            const content = readFileSync(path, "utf8");

            const events = content
                .split(/\r?\n/)
                .filter(line => line.trim())
                .map(line => JSON.parse(line));

            const outputPath = path.replace(
                /\.jsonl$/,
                ".pretty.json"
            );

            writeFileSync(
                outputPath,
                JSON.stringify(events, null, 4),
                "utf8"
            );

            formatted++;

            console.log(`[OK] ${outputPath}`);
        } catch (error) {
            failed++;
            console.error(`[ERROR] ${path}`, error);
        }
    }
}

formatDirectory(root);

console.log(`\nFormatted: ${formatted}`);
console.log(`Failed: ${failed}`);