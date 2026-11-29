import { test } from "node:test";
import assert from "node:assert/strict";
import { ApprovalBroker } from "../approval.ts";
import type { ApprovalDecision, ApprovalRequest } from "../approval.ts";

function deferred<T>()
{
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done =>
    {
        resolve = done;
    });

    return { promise, resolve };
}

const params = {
    sessionId: "session-test",
    toolName: "git_branch",
    callId: "call-test",
    reason: "Create branch feature/test"
};

test("approval forwards the exact request and one-shot decision", async () =>
{
    const broker = new ApprovalBroker();
    const requests: ApprovalRequest[] = [];

    broker.setHandler(async (request, signal) =>
    {
        assert.equal(signal.aborted, false);
        requests.push(request);
        return "allowed-once";
    });

    assert.deepEqual(await broker.handleRequest("approval/request", params), { outcome: "allowed-once" });
    assert.deepEqual(await broker.handleRequest("approval/request", params), { outcome: "allowed-once" });

    assert.equal(requests.length, 2);
    assert.notEqual(requests[0].id, requests[1].id);
    assert.deepEqual({ ...requests[0], id: requests[1].id }, requests[1]);
    assert.equal(requests[0].callId, params.callId);
    assert.equal(requests[0].reason, params.reason);
});

test("approval forwards rejected and cancelled without granting", async () =>
{
    const broker = new ApprovalBroker();

    for (const outcome of ["rejected", "cancelled"] as const)
    {
        broker.setHandler(async () => outcome);
        assert.deepEqual(await broker.handleRequest("approval/request", params), { outcome });
    }
});

test("missing handler fails closed", async () =>
{
    const broker = new ApprovalBroker();

    await assert.rejects(broker.handleRequest("approval/request", params), /unavailable/);
});

test("invalid and failed handlers fail closed", async () =>
{
    const broker = new ApprovalBroker();

    broker.setHandler(async () => "always" as ApprovalDecision);
    await assert.rejects(broker.handleRequest("approval/request", params), /Invalid approval decision/);

    broker.setHandler(async () =>
    {
        throw new Error("UI disconnected");
    });

    await assert.rejects(broker.handleRequest("approval/request", params), /UI disconnected/);
});

test("cancellation resolves pending approvals and ignores late grants", async () =>
{
    const broker = new ApprovalBroker();
    const answer = deferred<ApprovalDecision>();
    const started = deferred<AbortSignal>();

    broker.setHandler(async (_request, signal) =>
    {
        started.resolve(signal);
        return answer.promise;
    });

    const pending = broker.handleRequest("approval/request", params);
    const signal = await started.promise;

    broker.cancelPending();

    assert.deepEqual(await pending, { outcome: "cancelled" });
    assert.equal(signal.aborted, true);

    answer.resolve("allowed-once");
    assert.deepEqual(await pending, { outcome: "cancelled" });
});

test("changing the handler cancels in-flight decisions", async () =>
{
    const broker = new ApprovalBroker();
    const answer = deferred<ApprovalDecision>();
    const started = deferred<void>();

    broker.setHandler(async () =>
    {
        started.resolve();
        return answer.promise;
    });

    const pending = broker.handleRequest("approval/request", params);
    await started.promise;

    broker.setHandler(async () => "rejected");

    assert.deepEqual(await pending, { outcome: "cancelled" });
    assert.deepEqual(await broker.handleRequest("approval/request", params), { outcome: "rejected" });

    answer.resolve("allowed-once");
});

test("unsupported methods and malformed requests do not reach handler", async () =>
{
    const broker = new ApprovalBroker();
    let calls = 0;

    broker.setHandler(async () =>
    {
        calls++;
        return "allowed-once";
    });

    await assert.rejects(broker.handleRequest("unknown", params), /Unsupported/);
    await assert.rejects(broker.handleRequest("approval/request", { ...params, sessionId: 123 }), /Invalid/);
    await assert.rejects(broker.handleRequest("approval/request", { ...params, reason: 123 }), /Invalid/);

    assert.equal(calls, 0);
});
