import { defineInstrumentation } from "eve/instrumentation";
import {
  type CallMemo,
  callRequested,
  callSettled,
  interactionOpened,
  interactionSettled,
  memoOfCall,
  modelCallSettled,
  sessionEnded,
  sessionStarted,
} from "#lib/console/events.js";
import { pushEvents } from "#lib/console/push.js";
import { FACTORY_REPO } from "#lib/constants.js";

/**
 * Mirrors every session's progress into factory-console.
 *
 * @remarks
 * Lifecycle instrumentation runs for every channel (GitHub, Linear, intake),
 * unlike a channel's own `events`, which only see sessions that started on
 * that channel. Each handler maps one eve event to console events
 * (`agent/lib/console/events.ts`) and pushes them (`push.ts`); a push that
 * fails is logged and dropped, never thrown, so the console being down cannot
 * fail a turn. Without `CONSOLE_INGEST_URL`, this file does
 * nothing.
 *
 * The trace policy records call inputs and outputs, but only to find the pull
 * request the Foreman opens (`gh pr create` and the URL it prints). Otherwise
 * the handlers read identifiers, outcomes, tool names, and a few prompts the
 * console shows (an approval's request text).
 */
const memoOf = (value: unknown): CallMemo | undefined =>
  value &&
  typeof value === "object" &&
  typeof (value as { toolName?: unknown }).toolName === "string"
    ? (value as CallMemo)
    : undefined;

export default defineInstrumentation({
  events: {
    "call.requested": async (event, ctx) => {
      ctx.state.set({ ...memoOfCall(event) });
      await pushEvents(callRequested(event, FACTORY_REPO, new Date()));
    },
    "call.settled": async (event, ctx) => {
      await pushEvents(
        callSettled(event, memoOf(ctx.state.get()), FACTORY_REPO, new Date())
      );
    },
    "interaction.opened": async (event) => {
      await pushEvents(interactionOpened(event, FACTORY_REPO, new Date()));
    },
    "interaction.settled": async (event) => {
      await pushEvents(interactionSettled(event, FACTORY_REPO, new Date()));
    },
    "model.call.settled": async (event) => {
      await pushEvents(modelCallSettled(event, FACTORY_REPO, new Date()));
    },
    "session.ended": async (event) => {
      // `session.ended` carries only its own id, which is the console's key for
      // a top-level session and for a subagent's run alike; the console knows
      // a child by the parent it stored when the child started.
      await pushEvents(
        sessionEnded(event, event.sessionId, FACTORY_REPO, new Date())
      );
    },
    "session.started": async (event) => {
      await pushEvents(sessionStarted(event, FACTORY_REPO, new Date()));
    },
  },
  // Recorded content stays in this process: the handlers read only the
  // command of a `bash` call (is it `gh pr create`?) and that call's output
  // (the new pull request's URL), and forward nothing else of either.
  tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
});
