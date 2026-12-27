// The alert receiver in examples/webhooks/express-alerts.ts, run in-process:
// it needs a secret, bounds the body and its duplicate cache, and answers
// other methods with 405 and an Allow header. Requests go to the app through
// in-memory streams: no port is bound and nothing touches the network.

import { createServer, request, type IncomingHttpHeaders } from "node:http";
import { gzipSync } from "node:zlib";
import { Duplex } from "node:stream";

import { describe, expect, it } from "vitest";

import { createApp, PATH, SeenAlerts } from "../../examples/webhooks/express-alerts.js";
import type { AlertEvent } from "../../src/webhooks/index.js";
import { sign } from "./helpers.js";

const SECRET = "whsec_test_alert_secret_0001";

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** Two connected in-memory streams: what one side writes, the other reads. */
function streamPair(): [Duplex, Duplex] {
  const sides: Duplex[] = [];
  const make = (other: () => Duplex) =>
    new Duplex({
      read() {
        // Data arrives through push() from the other side.
      },
      write(chunk, _encoding, done) {
        other().push(chunk);
        done();
      },
      final(done) {
        other().push(null);
        done();
      },
    });
  sides.push(
    make(() => sides[1]!),
    make(() => sides[0]!),
  );
  return [sides[0]!, sides[1]!];
}

type Send = (
  method: string,
  body?: string | Buffer,
  headers?: Record<string, string>,
) => Promise<Reply>;

function start(
  handled: AlertEvent[],
  handle: (alert: AlertEvent) => void | Promise<void> = (alert) => {
    handled.push(alert);
  },
): Send {
  // A server that is never told to listen: each request gets its own stream pair.
  const server = createServer(createApp(SECRET, handle));
  return (method, body, headers = {}) =>
    new Promise<Reply>((resolve, reject) => {
      const [client, serverSide] = streamPair();
      server.emit("connection", serverSide);
      const req = request(
        {
          method,
          path: PATH,
          headers: { ...headers, Connection: "close" },
          createConnection: () => client,
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (text += chunk));
          res.on("end", () => {
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text });
          });
        },
      );
      req.on("error", reject);
      req.end(body);
    });
}

function post(send: Send, body: string, timestamp = Math.floor(Date.now() / 1000)) {
  return send("POST", body, {
    "Content-Type": "application/json",
    "X-Timestamp": String(timestamp),
    "X-Signature-V2": sign(SECRET, `${timestamp}.${body}`),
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
    const send = start(handled);
    expect((await post(send, alertBody("alt_1"))).status).toBe(204);
    expect((await post(send, alertBody("alt_1"))).status).toBe(204);
    expect(handled.map((a) => a.alert_id)).toEqual(["alt_1"]);
    const unsigned = await send("POST", alertBody("alt_2"), { "Content-Type": "application/json" });
    expect(unsigned.status).toBe(400);
    expect(JSON.parse(unsigned.body)).toEqual({ error: "missing_timestamp" });
  });

  it("retries a failed handler and refuses concurrent duplicates until completion", async () => {
    let entered!: () => void;
    let fail!: (error: Error) => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<void>((_, reject) => {
      fail = reject;
    });
    let attempts = 0;
    const send = start([], async () => {
      if (++attempts === 1) {
        entered();
        await pending;
      }
    });
    const body = alertBody("alt_retry");
    const first = post(send, body);
    await started;
    expect((await post(send, body)).status).toBe(503);
    fail(new Error("enqueue failed"));
    expect((await first).status).toBe(500);
    expect((await post(send, body)).status).toBe(204);
    expect((await post(send, body)).status).toBe(204);
    expect(attempts).toBe(2);
  });

  it("rejects gzip before verifying or handling the request", async () => {
    const handled: AlertEvent[] = [];
    const response = await start(handled)("POST", gzipSync(alertBody("alt_gzip")), {
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
    });
    expect(response.status).toBe(415);
    expect(handled).toEqual([]);
  });

  it("answers other methods with 405 and Allow: POST", async () => {
    const send = start([]);
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await send(method);
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe("POST");
    }
  });

  it("refuses a body over the limit before verifying it", async () => {
    const handled: AlertEvent[] = [];
    const send = start(handled);
    const res = await post(send, JSON.stringify({ padding: "x".repeat(70 * 1024) }));
    expect(res.status).toBe(413);
    expect(handled).toEqual([]);
  });

  it("keeps alert IDs for a day and at most 10,000 of them", () => {
    const seen = new SeenAlerts();
    const day = 24 * 60 * 60 * 1000;
    expect(seen.add("alt_a", 0)).toBe(true);
    expect(seen.add("alt_a", day - 1)).toBe(false);
    expect(seen.add("alt_a", day)).toBe(true);
    expect(seen.size).toBe(1);

    const full = new SeenAlerts();
    for (let i = 0; i < 10_001; i++) full.add(`alt_${i}`, 0);
    expect(full.size).toBe(10_000);
    // The oldest ID was evicted; the newest is still known.
    expect(full.add("alt_10000", 1)).toBe(false);
    expect(full.add("alt_0", 1)).toBe(true);
    expect(full.size).toBe(10_000);
  });

  it("refuses a live duplicate in a full cache without evicting anything", () => {
    const full = new SeenAlerts();
    for (let i = 0; i < 10_000; i++) full.add(`alt_${i}`, 0);
    expect(full.size).toBe(10_000);
    // A retry of the oldest ID is still a duplicate, and nothing is evicted for it.
    expect(full.add("alt_0", 1)).toBe(false);
    expect(full.add("alt_1", 1)).toBe(false);
    expect(full.size).toBe(10_000);
  });
});
