import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type ConsoleEvent,
  PUSH_ATTEMPTS,
  pushEvents,
} from "#lib/console/push.js";

const event: ConsoleEvent = {
  at: "2026-11-30T10:00:00.000Z",
  id: "k:run",
  item: { key: "s1", requester: "intake", source: "github", title: "t" },
  n: 1,
  type: "run.started",
  workspace: { handle: "acme-widgets", name: "widgets", repo: "acme/widgets" },
};

const noSleep = () => Promise.resolve();
const res = (status: number) => new Response("{}", { status });

describe("pushEvents", () => {
  beforeEach(() => {
    vi.stubEnv("CONSOLE_INGEST_URL", "http://console.test/api/ingest/events");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("posts the batch unauthenticated", async () => {
    const fetchMock = vi.fn().mockResolvedValue(res(200));
    const ok = await pushEvents([event], {
      fetch: fetchMock,
      sleep: noSleep,
    });
    expect(ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://console.test/api/ingest/events");
    expect(JSON.parse(init.body as string)).toEqual({
      events: [{ ...event, source: { agent: "eve-software-factory" } }],
    });
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(init.redirect).toBe("error");
  });

  test("tags each event with its Vercel deployment and station", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_abc");
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("VERCEL_REGION", "");
    const fetchMock = vi.fn().mockResolvedValue(res(200));
    await pushEvents(
      [
        { ...event, id: "s1", station: "analyst" },
        { ...event, id: "s2", source: { agent: "custom" } },
      ],
      { fetch: fetchMock, sleep: noSleep }
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const sent = JSON.parse(init.body as string).events;
    expect(sent[0].source).toEqual({
      agent: "eve-software-factory",
      deploymentId: "dpl_abc",
      environment: "production",
      station: "analyst",
    });
    expect(sent[1].source).toMatchObject({ agent: "custom" });
  });

  test("is a no-op without configuration or without events", async () => {
    const fetchMock = vi.fn();
    expect(await pushEvents([], { fetch: fetchMock })).toBe(false);
    vi.stubEnv("CONSOLE_INGEST_URL", "");
    expect(await pushEvents([event], { fetch: fetchMock })).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("retries a 5xx and a network error, then succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(res(503))
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce(res(200));
    expect(
      await pushEvents([event], { fetch: fetchMock, sleep: noSleep })
    ).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test("gives up after the attempt limit without throwing", async () => {
    const fetchMock = vi.fn().mockResolvedValue(res(503));
    expect(
      await pushEvents([event], { fetch: fetchMock, sleep: noSleep })
    ).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(PUSH_ATTEMPTS);
  });

  test("does not retry a rejection that cannot succeed", async () => {
    const fetchMock = vi.fn().mockResolvedValue(res(401));
    expect(
      await pushEvents([event], { fetch: fetchMock, sleep: noSleep })
    ).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
