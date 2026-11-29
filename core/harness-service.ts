import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";

import type {
    HarnessSession,
    RunOptions,
    RunResult
} from "@deepseek-ai/dsh-sdk-client";

import { isAbsolute, resolve } from "node:path";
import { ApprovalBroker } from "./approval.ts";
import type { ApprovalHandler } from "./approval.ts";

export type { ApprovalDecision, ApprovalHandler, ApprovalRequest } from "./approval.ts";

export class HarnessService
{

    private readonly harness: DeepSeekHarness;

    private session: HarnessSession | undefined;

    private starting = false;

    private busy = false;

    private readonly approvals = new ApprovalBroker();

    constructor(projectRoot: string)
    {
        const enablePwsh = process.env.ENABLE_PWSH === "true";
        const enableFs = process.env.ENABLE_FS === "true";
        const enableWeb = process.env.ENABLE_WEB === "true";
        const enableGit = process.env.ENABLE_GIT === "true";

        this.harness = new DeepSeekHarness({
            profile: "sdk-minimal",

            initializeTimeoutMs: 30000,
            approvalRequests: true,

            dshHome: resolve(projectRoot, ".dsh"),

            patches: [
                resolve(projectRoot, "patch/cordis.patch.yml"),
                resolve(projectRoot, "patch/disable.patch.yml"),

                ...(enableFs
                    ? [resolve(projectRoot, "patch/filesystem.patch.yml")]
                    : []),

                ...(enablePwsh
                    ? [resolve(projectRoot, "patch/pwsh.patch.yml")]
                    : []),

                ...(enableWeb
                    ? [resolve(projectRoot, "patch/web.patch.yml")]
                    : []),

                ...(enableGit
                    ? [resolve(projectRoot, "patch/git.patch.yml")]
                    : [])
            ],

            cwd: resolve(projectRoot, "workspace"),
            processCwd: resolve(projectRoot, "workspace"),

            provider: "polza",
            model: "deepseek/deepseek-v4-flash"
        });
    }

    setApprovalHandler(handler?: ApprovalHandler): void
    {
        this.approvals.setHandler(handler);
    }

    async start(workingDirectory?: string): Promise<void>
    {
        if (this.starting)
        {
            throw new Error("Harness session is already starting.");
        }

        if (this.session)
        {
            if (workingDirectory !== undefined)
            {
                throw new Error("Harness session is already started.");
            }

            return;
        }

        if (workingDirectory !== undefined && !isAbsolute(workingDirectory))
        {
            throw new Error("Working directory must be an absolute path.");
        }

        this.starting = true;

        try
        {
            this.harness.client.start();

            this.harness.client.onRequest((method, params) =>
                this.approvals.handleRequest(method, params)
            );

            await this.harness.start();

            const session = this.harness.session();

            if (workingDirectory !== undefined)
            {
                await session.setWorkingDirectory(workingDirectory);
            }

            this.session = session;
        }
        finally
        {
            this.starting = false;
        }
    }

    async run(
        prompt: string,
        options?: Pick<RunOptions, "onNotification" | "timeZone">
    ): Promise<RunResult>
    {

        if (!this.session)
        {
            throw new Error("Harness is not started.");
        }

        if (this.busy)
        {
            throw new Error("Harness is already running a request.");
        }

        this.busy = true;

        try
        {
            return await this.session.run(prompt, options);
        }
        finally
        {
            this.approvals.cancelPending();
            this.busy = false;
        }
    }

    async close(): Promise<void>
    {
        this.approvals.cancelPending();
        this.session = undefined;

        await this.harness.close();
    }
}
