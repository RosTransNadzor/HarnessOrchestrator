import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { ApprovalBroker } from "../backend/approval-broker.ts";
import { BackendClient } from "../main/backend-client.ts";
import type { BackendMessage } from "../shared/ipc.ts";

const electronRoot = fileURLToPath(new URL("../", import.meta.url));

function request(id: string)
{
    return { id, sessionId: "test", toolName: "mock-tool", reason: "test" };
}

async function waitFor(condition: () => boolean): Promise<void>
{
    const deadline = Date.now() + 5000;

    while (!condition())
    {
        assert.ok(Date.now() < deadline, "Timed out waiting for approval state");
        await delay(10);
    }
}

test("approval remains pending until a decision; duplicates are ignored", async () =>
{
    const messages: BackendMessage[] = [];
    const broker = new ApprovalBroker((message) => messages.push(message));
    const signal = new AbortController().signal;
    let settled = false;

    const pending = broker.handle(request("one"), signal).then((decision) =>
    {
        settled = true;
        return decision;
    });

    await delay(10);
    assert.equal(settled, false);
    assert.equal(messages[0]?.type, "approval:request");
    assert.equal(broker.finish("one", "allowed-once"), true);
    assert.equal(broker.finish("one", "rejected"), false);
    assert.equal(await pending, "allowed-once");
    assert.equal(messages[1]?.type, "approval:closed");
    assert.equal(messages.length, 2);
});

test("abort removes pending approval and pre-aborted requests are never displayed", async () =>
{
    const messages: BackendMessage[] = [];
    const broker = new ApprovalBroker((message) => messages.push(message));
    const controller = new AbortController();
    const pending = broker.handle(request("one"), controller.signal);

    controller.abort();

    assert.equal(await pending, "cancelled");
    assert.equal(broker.finish("one", "allowed-once"), false);
    assert.equal(await broker.handle(request("two"), controller.signal), "cancelled");
    assert.deepEqual(messages.map((message) => message.type), ["approval:request", "approval:closed"]);
});

test("shutdown cancels all requests and refuses new ones", async () =>
{
    const broker = new ApprovalBroker(() => {});
    const signal = new AbortController().signal;
    const first = broker.handle(request("one"), signal);
    const second = broker.handle(request("two"), signal);

    broker.close();

    assert.equal(await first, "cancelled");
    assert.equal(await second, "cancelled");
    assert.equal(await broker.handle(request("three"), signal), "cancelled");
});

test("real Node IPC: decisions, simultaneous approvals, abort and shutdown", { timeout: 30000 }, async () =>
{
    const root = await mkdtemp(join(tmpdir(), "harness-approval-"));
    let backend: BackendClient | undefined;

    try
    {
        await mkdir(join(root, "electron"));
        await mkdir(join(root, "core"));

        for (const directory of ["backend", "main", "shared"])
            await cp(join(electronRoot, directory), join(root, "electron", directory), { recursive: true });

        await cp(join(electronRoot, "tests", "fixtures", "harness-service.ts"), join(root, "core", "harness-service.ts"));
        await writeFile(join(root, "package.json"), '{"type":"module"}');
        await writeFile(join(root, ".env"), "");

        const client = new BackendClient(root, undefined, () => {});
        backend = client;
        await client.waitUntilReady();

        const single = client.run("single");
        await waitFor(() => client.pendingApprovals.length === 1);
        await assert.rejects(client.run("overlapping run"));

        const id = client.pendingApprovals[0]!.request.id;
        const response = client.respondApproval(id, "allowed-once");
        await assert.rejects(client.respondApproval(id, "rejected"));
        await response;
        assert.equal((await single).text, "allowed-once");
        assert.equal(client.pendingApprovals.length, 0);
        await assert.rejects(client.respondApproval(id, "allowed-once"));

        const multiple = client.run("multiple");
        await waitFor(() => client.pendingApprovals.length === 2);

        const [first, second] = client.pendingApprovals;
        await client.respondApproval(second!.request.id, "rejected");
        await waitFor(() => client.pendingApprovals.length === 1);
        assert.equal(client.pendingApprovals[0]!.request.id, first!.request.id);
        await client.respondApproval(first!.request.id, "cancelled");
        assert.equal((await multiple).text, "cancelled,rejected");

        const aborted = client.run("abort");
        await waitFor(() => client.pendingApprovals.length === 1);
        const abortedId = client.pendingApprovals[0]!.request.id;
        assert.equal((await aborted).text, "cancelled");
        assert.equal(client.pendingApprovals.length, 0);
        await assert.rejects(client.respondApproval(abortedId, "allowed-once"));

        const closing = client.run("single");
        const rejected = assert.rejects(closing);
        await waitFor(() => client.pendingApprovals.length === 1);
        await client.close();
        await rejected;
        assert.equal(client.pendingApprovals.length, 0);
    }
    finally
    {
        await backend?.close();
        await rm(root, { recursive: true, force: true });
    }
});
