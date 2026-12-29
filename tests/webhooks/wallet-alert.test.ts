import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { webhooks } from "../../src/webhooks/index.js";
import { NOW, SECRET, sign } from "./helpers.js";

const BODY = {
  alert_id: "aaaaaaaa-0000-4000-8000-000000000001",
  alert_event: "opened",
  alert_status: "OPEN",
  alert_code: "SANCTIONS_EXPOSURE",
  alert_title: "Sanctions exposure",
  risk_score: 92,
  severity: "CRITICAL",
  sanctions_hit: true,
  triggered_at: "2026-12-03T09:00:00.123456+00:00",
  screened_address_id: "bbbbbbbb-0000-4000-8000-000000000001",
  wallet_address: "0x1111111111111111111111111111111111111111",
  blockchain: "BASE",
  dominant_risk_category: "sanctions",
  ongoing_monitoring: true,
  screening_source: "TRANSACTION",
  transaction_id: "cccccccc-0000-4000-8000-000000000001",
  event_id: "dddddddd-0000-4000-8000-000000000001",
  application_id: "eeeeeeee-0000-4000-8000-000000000001",
  environment: "live",
  timestamp: NOW,
  created_at: NOW,
  webhook_type: "wallet.alert.triggered",
};

async function receive(extra: Record<string, unknown> = {}) {
  const body = JSON.stringify({ ...BODY, ...extra });
  const headers = { "x-signature": sign(SECRET, body), "x-timestamp": String(NOW) };
  const event = await webhooks.verify(body, headers, SECRET);
  if (event.webhook_type !== "wallet.alert.triggered") throw new Error("wrong event");
  return event;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("wallet.alert.triggered", () => {
  it("parses every field of a signed delivery", async () => {
    const event = await receive();
    expect(event).toEqual(BODY);
    expect(event.verifiedBy).toBe("signature");
  });

  it("keeps null fields and values this version does not know", async () => {
    const changed = {
      alert_event: "some_future_event",
      alert_status: "SOME_FUTURE_STATUS",
      alert_code: "SOME_FUTURE_CODE",
      severity: "SOME_FUTURE_SEVERITY",
      screening_source: "SOME_FUTURE_SOURCE",
      triggered_at: null,
      dominant_risk_category: null,
      transaction_id: null,
    };
    expect(await receive(changed)).toEqual({ ...BODY, ...changed });
  });

  it("rejects a tampered body", async () => {
    const body = JSON.stringify(BODY);
    const headers = { "x-signature": sign(SECRET, body), "x-timestamp": String(NOW) };
    await expect(
      webhooks.verify(body.replace('"risk_score":92', '"risk_score":1'), headers, SECRET),
    ).rejects.toMatchObject({ reason: "invalid_signature" });
  });
});
