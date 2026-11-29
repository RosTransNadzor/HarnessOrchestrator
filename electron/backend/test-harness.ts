import { HarnessService } from "../../core/harness-service.ts";

import { resolve } from "node:path";

export async function testHarness(
    projectRoot: string
): Promise<void> {

    process.loadEnvFile(
        resolve(projectRoot, ".env")
    );

    console.log("[Harness] Project root:", projectRoot);
    console.log("[Harness] Executable:", process.execPath);

    const service = new HarnessService(projectRoot);

    try {
        console.log("[Harness] Starting...");

        await service.start();

        console.log("[Harness] Started successfully");
        console.log("[Harness] Sending test prompt...");

        const result = await service.run(
            "Привет! Ответь одним предложением, что ты работаешь. Не используй инструменты."
        );

        console.log("[Harness] Session ID:", result.sessionId);
        console.log("[Harness] Response:", result.finalResponse);
        console.log("[Harness] Finish reason:", result.finishReason);
        console.log("[Harness] Events:", result.events.length);

    } finally {
        console.log("[Harness] Closing...");

        await service.close();

        console.log("[Harness] Closed");
    }
}