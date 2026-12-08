// The alert receiver in examples/webhooks/express-alerts.ts, run in-process:
// it needs a secret, bounds the body and its duplicate cache, and answers
// other methods with 405 and an Allow header.

import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { createApp, PATH } from "../../examples/webhooks/express-alerts.js";
import type { AlertEvent } from "../../src/webhooks/index.js";
import { sign } from "./helpers.js";

const SECRET = "whsec_test_alert_secret_0001";
let server: Server | undefined;

afterEach(async () => {
  await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
  server = undefined;
});

async function start(handled: AlertEvent[]): Promise<string> {
  const app = createApp(SECRET, (alert) => handled.push(alert));
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}${PATH}`;
}

function post(url: string, body: string, timestamp = Math.floor(Date.now() / 1000)) {
  return fetch(url, {
    method: "POST",
    body,
    headers: {
      "Content-Type": "application/json",
      "X-Timestamp": String(timestamp),
      "X-Signature-V2": sign(SECRET, `${timestamp}.${body}`),
    },
  });
}

const alertBody = (id: string) =>
  JSON.stringify({ alert_id: id, webhook_type: "alert.test", data: { label: "", value: "" } });

describe("express alert receiver example", () => {
  it("refuses to start without a secret", () => {
    expect(() => createApp("")).toThrow(/DIDIT_ALERT_SECRET/);
  });

  it("handles a signed alert once and refuses an unsigned one", async () => {
    const handled: AlertEvent[] = [];
    const url = await start(handled);
    expect((await post(url, alertBody("alt_1"))).status).toBe(204);
    expect((await post(url, alertBody("alt_1"))).status).toBe(204);
    expect(handled.map((a) => a.alert_id)).toEqual(["alt_1"]);
    const unsigned = await fetch(url, {
      method: "POST",
      body: alertBody("alt_2"),
      headers: { "Content-Type": "application/json" },
    });
    expect(unsigned.status).toBe(400);
    expect(await unsigned.json()).toEqual({ error: "missing_timestamp" });
  });

  it("answers other methods with 405 and Allow: POST", async () => {
    const url = await start([]);
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await fetch(url, { method });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }
  });

  it("refuses a body over the limit before verifying it", async () => {
    const handled: AlertEvent[] = [];
    const url = await start(handled);
    const res = await post(url, JSON.stringify({ padding: "x".repeat(70 * 1024) }));
    expect(res.status).toBe(413);
    expect(handled).toEqual([]);
  });

  it("keeps at most 10,000 alert IDs", async () => {
    const handled: AlertEvent[] = [];
    const url = await start(handled);
    // The cache is private; drive it through the route with the oldest ID evicted.
    for (let i = 0; i <= 10_000; i++) {
      await post(url, alertBody(`alt_${i}`));
    }
    expect(handled).toHaveLength(10_001);
    // alt_0 was evicted, so a retry of it is handled again; alt_10000 is still known.
    await post(url, alertBody("alt_0"));
    await post(url, alertBody("alt_10000"));
    expect(handled).toHaveLength(10_002);
  }, 60_000);
});
