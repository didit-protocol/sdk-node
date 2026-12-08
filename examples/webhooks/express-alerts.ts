// Didit alert webhook receiver for Express: team alerts sent to an Alert webhook
// destination (Organization settings > Team notifications).
//
//   npm install @didit-protocol/sdk-node express
//   DIDIT_ALERT_SECRET=whsec_... node examples/webhooks/express-alerts.ts

import express from "express";

import { webhooks, WebhookVerificationError } from "@didit-protocol/sdk-node";

// The full secret Didit showed when you added the destination, including "whsec_".
const secret = process.env.DIDIT_ALERT_SECRET ?? "";
const app = express();
const handled = new Set<string>();

// express.raw keeps the exact body bytes the signature covers.
app.post("/webhooks/didit-alerts", express.raw({ type: "application/json" }), async (req, res) => {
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
  // Answer within 5 seconds; every retry carries the same alert_id.
  res.sendStatus(204);
  if (handled.has(alert.alert_id)) return;
  handled.add(alert.alert_id);
  switch (alert.webhook_type) {
    case "alert.service.degraded":
      console.log(alert.data.service_name, "is", alert.data.status, "since", alert.data.started_at);
      break;
    case "alert.service.recovered":
      console.log(alert.data.service_name, "recovered after", alert.data.duration_minutes, "min");
      break;
    case "alert.billing.autorefill_failed":
      console.log("top-up failed; auto-refill paused:", alert.data.paused === true);
      break;
    default:
      // Unknown alert types arrive here too, with every field as sent.
      console.log(alert.severity, alert.title, alert.data.label, alert.data.value, alert.url);
  }
});

app.listen(8000, () => {
  console.log("Listening on http://localhost:8000/webhooks/didit-alerts");
});
