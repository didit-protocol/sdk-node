// Didit alert webhook receiver for Express: team alerts sent to an Alert webhook
// destination (Organization settings > Team notifications).
//
//   npm install @didit-protocol/sdk-node express
//   DIDIT_ALERT_SECRET=whsec_... node examples/webhooks/express-alerts.ts

import { pathToFileURL } from "node:url";

import express from "express";

import { webhooks, WebhookVerificationError, type AlertEvent } from "@didit-protocol/sdk-node";

export const PATH = "/webhooks/didit-alerts";
// Alerts are small; refuse anything larger with 413 before reading it all.
const BODY_LIMIT = "64kb";
// Retries carry the same alert_id. Keep each ID for a day (at least as long as an
// alert is retried) and at most 10,000 of them, so memory stays bounded.
const SEEN_TTL_MS = 24 * 60 * 60 * 1000;
const SEEN_MAX = 10_000;

/** Alert IDs already handled, oldest first, with when each expires. */
export class SeenAlerts {
  private readonly expires = new Map<string, number>();

  has(id: string, now = Date.now()): boolean {
    return (this.expires.get(id) ?? 0) > now;
  }

  /** Records `id`; false when it was already recorded and has not expired. */
  add(id: string, now = Date.now()): boolean {
    // A live duplicate changes nothing: check it before making room.
    if (this.has(id, now)) return false;
    this.expires.delete(id);
    for (const [key, at] of this.expires) {
      if (at > now && this.expires.size < SEEN_MAX) break;
      this.expires.delete(key);
    }
    this.expires.set(id, now + SEEN_TTL_MS);
    return true;
  }

  get size(): number {
    return this.expires.size;
  }
}

export function createApp(
  secret: string,
  handle: (alert: AlertEvent) => void | Promise<void> = logAlert,
) {
  // No route without a secret: every delivery would fail verification anyway.
  if (!secret) throw new Error("Set DIDIT_ALERT_SECRET to the destination's whsec_ secret.");
  const seen = new SeenAlerts();
  const inFlight = new Set<string>();
  const app = express();

  // express.raw keeps the exact body bytes the signature covers.
  app.post(
    PATH,
    express.raw({ type: "application/json", limit: BODY_LIMIT, inflate: false }),
    async (req, res) => {
      if (!Buffer.isBuffer(req.body)) {
        res.status(400).json({ error: "expected a JSON body" });
        return;
      }
      let alert;
      try {
        alert = await webhooks.verifyAlert(req.body, req.headers, secret);
      } catch (error) {
        if (error instanceof WebhookVerificationError) {
          res.status(400).json({ error: error.reason });
          return;
        }
        throw error;
      }
      const id = alert.alert_id;
      if (typeof id !== "string" || !id) {
        res.sendStatus(400);
        return;
      }
      if (seen.has(id)) {
        res.sendStatus(204);
        return;
      }
      if (inFlight.has(id) || inFlight.size >= SEEN_MAX) {
        res.sendStatus(503);
        return;
      }
      inFlight.add(id);
      try {
        await handle(alert);
        seen.add(id);
      } catch {
        res.sendStatus(500);
        return;
      } finally {
        inFlight.delete(id);
      }
      res.sendStatus(204);
    },
  );
  app.all(PATH, (_req, res) => {
    res.set("Allow", "POST").sendStatus(405);
  });
  return app;
}

function logAlert(alert: AlertEvent): void {
  console.log(alert.webhook_type, alert.alert_id);
  if (alert.webhook_type === "alert.service.degraded") {
    const data = alert.data;
    if (
      typeof data === "object" &&
      data !== null &&
      "service_name" in data &&
      typeof data.service_name === "string"
    )
      console.log(data.service_name);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The full secret Didit showed when you added the destination, including "whsec_".
  createApp(process.env.DIDIT_ALERT_SECRET ?? "").listen(8000, () => {
    console.log(`Listening on http://localhost:8000${PATH}`);
  });
}
