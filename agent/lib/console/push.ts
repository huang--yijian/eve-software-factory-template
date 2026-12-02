/**
 * Pushes run events to factory-console's `POST /api/ingest/events`.
 *
 * @remarks
 * Configured by `CONSOLE_INGEST_URL`, the full endpoint URL. Without it,
 * pushing is a no-op, so a deployment that does not run the console is
 * unaffected.
 *
 * Requests are unauthenticated (demo). The console drops an event id it
 * already applied, so a retry after a lost response is safe.
 */

export interface ConsoleEvent {
  readonly at: string;
  readonly id: string;
  readonly item: {
    readonly key: string;
    readonly requester: string;
    readonly source: "github" | "teams";
    readonly title: string;
  };
  readonly n: number;
  /** Where the event came from; `pushEvents` fills it in when absent. */
  readonly source?: Readonly<Record<string, unknown>>;
  readonly type: string;
  readonly workspace: {
    readonly handle: string;
    readonly name: string;
    readonly repo: string;
  };
  readonly [field: string]: unknown;
}

export const PUSH_TIMEOUT_MS = 10_000;
export const PUSH_ATTEMPTS = 3;
const RETRY_BASE_MS = 500;

export const AGENT_NAME = "eve-software-factory";

/**
 * Describes this deployment for the console's `source` column: the Vercel
 * deployment, agent name, and (when the event concerns one) the station.
 * Empty values are left out.
 */
export const sourceOf = (
  event: Pick<ConsoleEvent, "source"> & { readonly station?: unknown }
): Record<string, unknown> => {
  const { env } = process;
  const fields: Record<string, unknown> = {
    agent: AGENT_NAME,
    deploymentId: env.VERCEL_DEPLOYMENT_ID,
    deploymentUrl: env.VERCEL_URL,
    environment: env.VERCEL_ENV,
    gitSha: env.VERCEL_GIT_COMMIT_SHA,
    projectId: env.VERCEL_PROJECT_ID,
    region: env.VERCEL_REGION,
    station: event.station,
    ...event.source,
  };
  return Object.fromEntries(
    Object.entries(fields).filter(([, v]) => v !== undefined && v !== "")
  );
};

export interface PushDeps {
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** A 4xx other than a rate limit or timeout will not succeed on retry. */
const retryable = (status: number) =>
  status >= 500 || status === 429 || status === 408;

/**
 * Sends a batch of events, retrying transient failures.
 *
 * @remarks
 * Never throws: a lost event must not fail the agent turn it describes.
 *
 * @returns Whether the console accepted the batch.
 */
export const pushEvents = async (
  events: readonly ConsoleEvent[],
  deps: PushDeps = {}
): Promise<boolean> => {
  const url = process.env.CONSOLE_INGEST_URL;
  if (!url || events.length === 0) {
    return false;
  }
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? wait;
  const body = JSON.stringify({
    events: events.map((event) => ({ ...event, source: sourceOf(event) })),
  });

  for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt += 1) {
    // Attempts are sequential on purpose: each waits out a backoff first.
    let status = 0;
    try {
      // biome-ignore lint/performance/noAwaitInLoops: retries are sequential by design
      const response = await doFetch(url, {
        body,
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
      if (response.ok) {
        return true;
      }
      ({ status } = response);
      if (!retryable(status)) {
        console.warn("console ingest rejected", { status });
        return false;
      }
    } catch (error) {
      console.warn("console ingest failed", {
        attempt,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (attempt < PUSH_ATTEMPTS) {
      await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }
  console.warn("console ingest gave up", { events: events.length });
  return false;
};
