import type { InstrumentationEvent } from "eve/instrumentation";
import type { ConsoleEvent } from "./push.js";

/**
 * Maps eve lifecycle events onto factory-console's ingest vocabulary.
 *
 * @remarks
 * One console work item per root session (its key is the root session id),
 * one run. The factory's stations are the `run_<station>` tool calls on the
 * root session; a subagent's own events carry the same `rootSessionId` but a
 * different `sessionId` and are left out, apart from their model cost, which
 * belongs to the run. Pure, so the mapping is testable without a session.
 */

export const STATIONS = [
  "classifier",
  "analyst",
  "implementer",
  "reviewer",
] as const;
export type Station = (typeof STATIONS)[number];

const STATION_TOOLS: Readonly<Record<string, Station>> = {
  run_analyst: "analyst",
  run_classifier: "classifier",
  run_implementer: "implementer",
  run_reviewer: "reviewer",
};

/** Calls worth a line in the run log besides the stations. */
const LOGGED_TOOLS = new Set(["run_researcher", "triage_work_item"]);

const FOREMAN = "Foreman";
const MAX_TEXT = 1000;

export const stationOfTool = (toolName: string): Station | undefined =>
  STATION_TOOLS[toolName];

const HANDLE_INVALID = /[^a-z0-9._-]+/g;
const HANDLE_LEADING = /^[^a-z0-9]+/;

/** The console handle for `owner/repo`: lowercase, `[a-z0-9._-]`. */
export const workspaceHandle = (repo: string): string =>
  repo
    .toLowerCase()
    .replace(HANDLE_INVALID, "-")
    .replace(HANDLE_LEADING, "")
    .slice(0, 100) || "factory";

const clip = (value: string): string =>
  value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT - 1)}…` : value;

const errorText = (error: unknown): string => {
  if (typeof error === "string") {
    return clip(error);
  }
  if (error && typeof error === "object" && "message" in error) {
    return clip(String((error as { message: unknown }).message));
  }
  return "unknown error";
};

export interface Identity {
  readonly channelKind?: string;
  readonly repo: string;
  readonly rootSessionId: string;
  readonly title?: string;
}

const envelope = (
  identity: Identity,
  idempotencyKey: string,
  suffix: string,
  at: Date
) => ({
  at: at.toISOString(),
  id: `${idempotencyKey}:${suffix}`,
  item: {
    key: identity.rootSessionId,
    requester: identity.channelKind ?? "agent",
    source: "github" as const,
    title: clip(identity.title?.trim() || `Session ${identity.rootSessionId}`),
  },
  n: 1,
  workspace: {
    handle: workspaceHandle(identity.repo),
    name: identity.repo.split("/").at(-1) || identity.repo,
    repo: identity.repo,
  },
});

/** What `call.requested` leaves for its `call.settled`, which carries no tool name. */
export interface CallMemo {
  readonly toolName: string;
}

export const isRootScope = (scope: {
  rootSessionId: string;
  sessionId: string;
}): boolean => scope.rootSessionId === scope.sessionId;

export const sessionStarted = (
  event: InstrumentationEvent<"session.started">,
  repo: string,
  at: Date
): ConsoleEvent[] => {
  if (event.sessionId !== event.rootSessionId) {
    return [];
  }
  const identity: Identity = {
    channelKind: event.channelKind,
    repo,
    rootSessionId: event.rootSessionId,
    title: event.title,
  };
  const key = event.idempotencyKey;
  return [
    {
      ...envelope(identity, key, "run", at),
      kind: "first_attempt",
      type: "run.started",
    },
    {
      ...envelope(identity, key, "log", at),
      actor: "conductor",
      text: `Session started${event.channelKind ? ` via ${event.channelKind}` : ""}`,
      type: "log",
      who: FOREMAN,
    },
  ];
};

export const callRequested = (
  event: InstrumentationEvent<"call.requested">,
  repo: string,
  at: Date
): ConsoleEvent[] => {
  if (!isRootScope(event.scope)) {
    return [];
  }
  const identity: Identity = { repo, rootSessionId: event.scope.rootSessionId };
  const station = stationOfTool(event.toolName);
  if (station) {
    return [
      {
        ...envelope(identity, event.idempotencyKey, "step", at),
        station,
        step: { kind: "running" },
        type: "station.updated",
      },
      {
        ...envelope(identity, event.idempotencyKey, "log", at),
        actor: "conductor",
        text: `Sent to ${station}`,
        type: "log",
        who: FOREMAN,
      },
    ];
  }
  if (LOGGED_TOOLS.has(event.toolName)) {
    return [
      {
        ...envelope(identity, event.idempotencyKey, "log", at),
        actor: "conductor",
        text: `Called ${event.toolName}`,
        type: "log",
        who: FOREMAN,
      },
    ];
  }
  return [];
};

export const callSettled = (
  event: InstrumentationEvent<"call.settled">,
  memo: CallMemo | undefined,
  repo: string,
  at: Date
): ConsoleEvent[] => {
  if (!(memo && isRootScope(event.scope))) {
    return [];
  }
  const identity: Identity = { repo, rootSessionId: event.scope.rootSessionId };
  const station = stationOfTool(memo.toolName);
  const ok = event.outcome === "completed";
  const reason = ok
    ? "done"
    : `${event.outcome}${event.error ? `: ${errorText(event.error)}` : ""}`;
  if (station) {
    const step = ok
      ? { kind: "done", summary: `${station} finished` }
      : { kind: "failed", summary: clip(`${station} ${reason}`) };
    return [
      {
        ...envelope(identity, event.idempotencyKey, "step", at),
        station,
        step,
        type: "station.updated",
      },
      {
        ...envelope(identity, event.idempotencyKey, "log", at),
        actor: "station",
        text: ok ? "Finished" : clip(`Did not finish (${reason})`),
        type: "log",
        who: station,
      },
    ];
  }
  if (LOGGED_TOOLS.has(memo.toolName)) {
    return [
      {
        ...envelope(identity, event.idempotencyKey, "log", at),
        actor: "conductor",
        text: clip(`${memo.toolName} ${reason}`),
        type: "log",
        who: FOREMAN,
      },
    ];
  }
  return [];
};

/**
 * eve's `usage` carries tokens only: its `costUsd` is declared but never
 * filled. The spend is the AI Gateway's `providerMetadata.gateway.cost`,
 * which eve keeps (number or numeric string) even when content capture is off.
 */
const modelCostUsd = (
  event: InstrumentationEvent<"model.call.settled"> & { outcome: "completed" }
): number | undefined => {
  const gateway = (
    event.providerMetadata as { gateway?: { cost?: unknown } } | undefined
  )?.gateway;
  const raw = gateway?.cost ?? event.usage.costUsd;
  const usd = typeof raw === "string" ? Number(raw) : raw;
  return typeof usd === "number" && Number.isFinite(usd) && usd > 0
    ? usd
    : undefined;
};

export const modelCallSettled = (
  event: InstrumentationEvent<"model.call.settled">,
  repo: string,
  at: Date
): ConsoleEvent[] => {
  if (event.outcome !== "completed") {
    return [];
  }
  const usd = modelCostUsd(event);
  if (usd === undefined) {
    return [];
  }
  const identity: Identity = { repo, rootSessionId: event.scope.rootSessionId };
  return [
    {
      ...envelope(identity, event.idempotencyKey, "cost", at),
      type: "cost",
      usd,
    },
  ];
};

export const interactionOpened = (
  event: InstrumentationEvent<"interaction.opened">,
  repo: string,
  at: Date
): ConsoleEvent[] => {
  if (!isRootScope(event.scope)) {
    return [];
  }
  const identity: Identity = { repo, rootSessionId: event.scope.rootSessionId };
  const prompt = clip(event.request?.prompt ?? event.call?.name ?? event.kind);
  const key = event.idempotencyKey;
  let state: Record<string, unknown> | undefined;
  if (event.kind === "approval") {
    state = {
      action: clip(event.call?.name ?? prompt),
      kind: "approval",
      requestedBy: FOREMAN,
      why: prompt,
    };
  } else if (event.kind === "question") {
    state = {
      askedOf: "requester",
      kind: "clarification",
      questions: [prompt],
    };
  }
  return [
    ...(state
      ? [
          {
            ...envelope(identity, key, "state", at),
            state,
            text: prompt,
            type: "item.state",
          },
        ]
      : []),
    {
      ...envelope(identity, key, "log", at),
      actor: "conductor",
      text: `Waiting on ${event.kind}: ${prompt}`,
      type: "log",
      who: FOREMAN,
    },
  ];
};

export const interactionSettled = (
  event: InstrumentationEvent<"interaction.settled">,
  repo: string,
  at: Date
): ConsoleEvent[] => {
  if (!isRootScope(event.scope)) {
    return [];
  }
  const identity: Identity = { repo, rootSessionId: event.scope.rootSessionId };
  const key = event.idempotencyKey;
  const resumes = event.kind === "approval" || event.kind === "question";
  return [
    ...(resumes
      ? [
          {
            ...envelope(identity, key, "state", at),
            state: { kind: "working" },
            text: `${event.kind} ${event.outcome}`,
            type: "item.state",
          },
        ]
      : []),
    {
      ...envelope(identity, key, "log", at),
      actor: "person",
      text: `${event.kind} ${event.outcome}`,
      type: "log",
      who: event.responder?.type ?? "person",
    },
  ];
};

export const sessionEnded = (
  event: InstrumentationEvent<"session.ended">,
  rootSessionId: string,
  repo: string,
  at: Date
): ConsoleEvent[] => {
  const identity: Identity = { repo, rootSessionId };
  const failed = event.outcome === "failed";
  return [
    {
      ...envelope(identity, event.idempotencyKey, "end", at),
      message: failed ? errorText(event.error) : undefined,
      outcome: failed ? "failed" : null,
      type: "run.ended",
    },
    {
      ...envelope(identity, event.idempotencyKey, "log", at),
      actor: "conductor",
      text: failed
        ? `Session failed: ${errorText(event.error)}`
        : "Session ended",
      type: "log",
      who: FOREMAN,
    },
  ];
};
