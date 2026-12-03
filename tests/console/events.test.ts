import { describe, expect, test } from "vitest";
import {
  callRequested,
  callSettled,
  interactionOpened,
  interactionSettled,
  memoOfCall,
  modelCallSettled,
  pullRequestClosed,
  pullRequestRegistered,
  sessionEnded,
  sessionStarted,
  workspaceHandle,
} from "#lib/console/events.js";

const at = new Date("2026-11-30T10:00:00Z");
const repo = "acme/widgets";
const root = { rootSessionId: "s1", sessionId: "s1" };
const child = { rootSessionId: "s1", sessionId: "s1.child" };
// The mapping reads only these fields; the full event types are eve's.
const ev = (e: Record<string, unknown>): any => e;

describe("workspaceHandle", () => {
  test("slugs owner/repo into the console's handle alphabet", () => {
    expect(workspaceHandle("Acme/Widgets.js")).toBe("acme-widgets.js");
    expect(workspaceHandle("///")).toBe("factory");
  });
});

describe("root-session scoping", () => {
  test("a subagent's own call, interaction, and session start map to nothing", () => {
    expect(
      callRequested(
        ev({ idempotencyKey: "k", scope: child, toolName: "run_analyst" }),
        repo,
        at
      )
    ).toEqual([]);
    expect(
      interactionOpened(
        ev({ idempotencyKey: "k", kind: "approval", scope: child }),
        repo,
        at
      )
    ).toEqual([]);
    expect(
      sessionStarted(
        ev({ idempotencyKey: "k", rootSessionId: "s1", sessionId: "s1.child" }),
        repo,
        at
      )
    ).toEqual([]);
  });

  test("a subagent session start becomes a child agent run naming its parent and station", () => {
    const out = sessionStarted(
      ev({
        agentName: "analyst",
        idempotencyKey: "k",
        parentLineage: {
          callId: "c1",
          sessionId: "s1",
          subagentName: "analyst",
          turnId: "t1",
        },
        rootSessionId: "s1",
        sessionId: "s1.child",
      }),
      repo,
      at
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      item: { key: "s1.child", parentKey: "s1" },
      kind: "first_attempt",
      source: { agentName: "analyst" },
      type: "run.started",
    });
  });

  test("a root session start names no parent", () => {
    const [started] = sessionStarted(
      ev({ idempotencyKey: "k", rootSessionId: "s1", sessionId: "s1" }),
      repo,
      at
    );
    expect(started?.item).not.toHaveProperty("parentKey");
    expect(started).not.toHaveProperty("source");
  });

  test("a subagent session's end is keyed by its own id, with no parent", () => {
    const [ended] = sessionEnded(
      ev({ idempotencyKey: "k", outcome: "completed", sessionId: "s1.child" }),
      "s1.child",
      repo,
      at
    );
    expect(ended).toMatchObject({
      item: { key: "s1.child" },
      type: "run.ended",
    });
    expect(ended?.item).not.toHaveProperty("parentKey");
  });

  test("a subagent's model cost still counts toward the run", () => {
    const [cost] = modelCallSettled(
      ev({
        idempotencyKey: "m1",
        outcome: "completed",
        scope: child,
        usage: { costUsd: 0.5 },
      }),
      repo,
      at
    );
    expect(cost).toMatchObject({ item: { key: "s1" }, type: "cost", usd: 0.5 });
  });

  test.each([
    ["a number", 0.25],
    ["a numeric string", "0.25"],
  ])("reads the Gateway cost from providerMetadata as %s", (_, raw) => {
    const [cost] = modelCallSettled(
      ev({
        idempotencyKey: "m2",
        outcome: "completed",
        providerMetadata: { gateway: { cost: raw } },
        scope: root,
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
      repo,
      at
    );
    expect(cost).toMatchObject({ type: "cost", usd: 0.25 });
  });

  test("emits nothing when the Gateway reports no cost", () => {
    expect(
      modelCallSettled(
        ev({
          idempotencyKey: "m3",
          outcome: "completed",
          providerMetadata: { gateway: { generationId: "g1" } },
          scope: root,
          usage: { inputTokens: 10, outputTokens: 5 },
        }),
        repo,
        at
      )
    ).toEqual([]);
  });
});

describe("stations", () => {
  test("run_<station> request starts the step; settle finishes or fails it", () => {
    const [step] = callRequested(
      ev({ idempotencyKey: "c1", scope: root, toolName: "run_analyst" }),
      repo,
      at
    );
    expect(step).toMatchObject({
      id: "c1:step",
      station: "analyst",
      step: { kind: "running" },
      type: "station.updated",
    });

    const done = callSettled(
      ev({ idempotencyKey: "c1s", outcome: "completed", scope: root }),
      { toolName: "run_analyst" },
      repo,
      at
    );
    expect(done[0]).toMatchObject({
      station: "analyst",
      step: { kind: "done" },
    });
    const failed = callSettled(
      ev({
        error: { message: "boom" },
        idempotencyKey: "c1s",
        outcome: "failed",
        scope: root,
      }),
      { toolName: "run_analyst" },
      repo,
      at
    );
    expect(failed[0]).toMatchObject({ step: { kind: "failed" } });
    expect(JSON.stringify(failed)).toContain("boom");
  });

  test("ordinary tools are not mirrored; a settle without its memo is dropped", () => {
    expect(
      callRequested(
        ev({ idempotencyKey: "c", scope: root, toolName: "bash" }),
        repo,
        at
      )
    ).toEqual([]);
    expect(
      callSettled(
        ev({ idempotencyKey: "c", outcome: "completed", scope: root }),
        undefined,
        repo,
        at
      )
    ).toEqual([]);
  });
});

describe("interactions", () => {
  test("an approval parks the item, and answering resumes it", () => {
    const [state] = interactionOpened(
      ev({
        call: { callId: "x", name: "mark_ready" },
        idempotencyKey: "i1",
        kind: "approval",
        request: { prompt: "Mark PR ready?" },
        scope: root,
      }),
      repo,
      at
    );
    expect(state).toMatchObject({
      state: { action: "mark_ready", kind: "approval" },
      type: "item.state",
    });
    const [back] = interactionSettled(
      ev({
        idempotencyKey: "i1s",
        kind: "approval",
        outcome: "approved",
        scope: root,
      }),
      repo,
      at
    );
    expect(back).toMatchObject({ state: { kind: "working" } });
  });

  test("a budget prompt only logs", () => {
    const out = interactionOpened(
      ev({ idempotencyKey: "i2", kind: "budget", scope: root }),
      repo,
      at
    );
    expect(out.map((e) => e.type)).toEqual(["log"]);
  });
});

describe("session end", () => {
  test("failure carries the error; a clean end has a null outcome", () => {
    const [failed] = sessionEnded(
      ev({ error: { message: "x" }, idempotencyKey: "e", outcome: "failed" }),
      "s1",
      repo,
      at
    );
    expect(failed).toMatchObject({
      message: "x",
      outcome: "failed",
      type: "run.ended",
    });
    const [ok] = sessionEnded(
      ev({ idempotencyKey: "e", outcome: "completed" }),
      "s1",
      repo,
      at
    );
    expect(ok).toMatchObject({ outcome: null });
  });

  test("every event id is unique within a mapping", () => {
    const out = sessionStarted(
      ev({
        channelKind: "intake",
        idempotencyKey: "k",
        rootSessionId: "s1",
        sessionId: "s1",
        title: "T",
      }),
      repo,
      at
    );
    expect(new Set(out.map((e) => e.id)).size).toBe(out.length);
    expect(out[0]).toMatchObject({ item: { requester: "intake", title: "T" } });
  });
});

describe("pull request registry", () => {
  test("registering links the session to its pull request through the event source", () => {
    const [log] = pullRequestRegistered("s1", 12, repo, at);
    expect(log).toMatchObject({
      item: { key: "s1" },
      source: { pullRequest: 12 },
      type: "log",
    });
    expect(log?.id).toBe("pr-registered:s1:12");
  });

  test("a merge is shipped by whoever merged it, anything else abandoned", () => {
    const [merged] = pullRequestClosed(
      { deliveryId: "d1", merged: true, mergedBy: "octo", pullRequest: 12 },
      repo,
      at
    );
    expect(merged).toMatchObject({
      item: { key: "pull_request:12" },
      source: { pullRequest: 12 },
      state: { kind: "shipped", mergedBy: "octo", pr: 12 },
      type: "item.state",
    });
    const [dropped] = pullRequestClosed(
      { deliveryId: "d2", merged: false, pullRequest: 12 },
      repo,
      at
    );
    expect(dropped?.state).toEqual({ kind: "abandoned", pr: 12 });
    expect(merged?.id).not.toBe(dropped?.id);
  });
});

describe("pull request creation", () => {
  const url = "https://github.com/acme/widgets/pull/18";
  const create = memoOfCall({
    input: { command: 'gh pr create --draft --title "T" --body "B"' },
    toolName: "bash",
  });
  const settled = (output: unknown, scope = root, outcome = "completed") =>
    callSettled(
      ev({ idempotencyKey: "b1", outcome, output, scope }),
      create,
      repo,
      at
    );

  test("only a bash call running gh pr create is remembered as one", () => {
    expect(create).toEqual({ pullRequestCreate: true, toolName: "bash" });
    expect(
      memoOfCall({ input: { command: "git push" }, toolName: "bash" })
    ).toEqual({ toolName: "bash" });
    expect(
      memoOfCall({ input: { command: "gh pr create" }, toolName: "other" })
    ).toEqual({ toolName: "other" });
    expect(memoOfCall({ input: undefined, toolName: "bash" })).toEqual({
      toolName: "bash",
    });
  });

  test("the URL gh printed is reported on the root session, with its number", () => {
    const [log] = settled({ exitCode: 0, stdout: `${url}\n` });
    expect(log).toMatchObject({
      item: { key: "s1" },
      source: { pullRequest: 18, pullRequestUrl: url },
      type: "log",
    });
    expect(log?.id).toBe("b1:pr");
  });

  test("a failed command, output without a URL, or a subagent reports nothing", () => {
    expect(settled({ exitCode: 1, stdout: `${url}\n` })).toEqual([]);
    expect(settled({ exitCode: 0, stdout: "no url here" })).toEqual([]);
    expect(settled(undefined)).toEqual([]);
    expect(settled({ exitCode: 0, stdout: url }, child)).toEqual([]);
    expect(settled({ exitCode: 0, stdout: url }, root, "failed")).toEqual([]);
  });
});
