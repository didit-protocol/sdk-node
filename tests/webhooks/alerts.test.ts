// Alert webhooks (docs/DESIGN.md section 9.5): the published examples, the
// signature over `X-Timestamp + "." + raw body`, the order of the checks, and
// forward-compatible typing. `tsc` checks the expectTypeOf assertions.

import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import { APIClient } from "../../src/core/api-client.js";
import { ConfigurationError } from "../../src/core/errors.js";
import Didit from "../../src/index.js";
import {
  alertRawJson,
  verifyAlertWebhook,
  verifyWebhook,
  webhooks,
  type AlertEvent,
} from "../../src/webhooks/index.js";
import { WebhookHelpers } from "../../src/webhooks/resource.js";
import { delivery, payload, reasonOf, sign } from "./helpers.js";

const SECRET = "whsec_test_alert_secret_0001";
const NOW = 1_795_594_511;

const EXAMPLES = (
  JSON.parse(readFileSync(new URL("./fixtures/alert-examples.json", import.meta.url), "utf-8")) as {
    alerts: { webhook_type: string; body: string }[];
  }
).alerts;

/** Headers the way Didit's alert sender signs an attempt. */
function signed(
  body: string | Uint8Array,
  timestamp: number | string = NOW,
  secret = SECRET,
): Record<string, string> {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const message = Buffer.concat([Buffer.from(`${timestamp}.`), bytes]);
  return {
    "Content-Type": "application/json",
    "User-Agent": "Didit-Alerts/1.0",
    "X-Timestamp": String(timestamp),
    "X-Signature-V2": sign(secret, message),
  };
}

const TEST_BODY = '{"alert_id":"alt_0000000000000012","webhook_type":"alert.test"}';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("published examples", () => {
  it("has all twelve alert types", () => {
    expect(EXAMPLES.map((e) => e.webhook_type).sort()).toEqual(
      [
        "alert.aml.monitoring_hit",
        "alert.billing.autorefill_failed",
        "alert.billing.backup_card_charged",
        "alert.billing.bank_connections_ending",
        "alert.billing.low_balance",
        "alert.business_verification.in_review",
        "alert.service.degraded",
        "alert.service.recovered",
        "alert.test",
        "alert.transaction.held",
        "alert.verification.in_review",
        "alert.webhook.delivery_failing",
      ].sort(),
    );
  });

  it.each(EXAMPLES)(
    "verifies and returns $webhook_type as sent",
    async ({ webhook_type, body }) => {
      const alert = await verifyAlertWebhook(body, signed(body), SECRET);
      expect(alert.webhook_type).toBe(webhook_type);
      expect(alert).toEqual(JSON.parse(body));
      expect(alert.alert_id).toMatch(/^alt_[0-9a-f]{16}$/);
      expect(alert.data).toHaveProperty("event", expect.any(String));
    },
  );

  it("accepts the body as bytes and as an ArrayBuffer", async () => {
    const bytes = new TextEncoder().encode(TEST_BODY);
    const headers = signed(TEST_BODY);
    expect((await verifyAlertWebhook(bytes, headers, SECRET)).webhook_type).toBe("alert.test");
    expect((await verifyAlertWebhook(bytes.buffer, headers, SECRET)).webhook_type).toBe(
      "alert.test",
    );
  });
});

describe("signature", () => {
  it("matches a signature computed independently of the SDK", async () => {
    // hmac.new(b"whsec_test_alert_secret_0001", b"1795594511." + body, sha256).hexdigest() in Python.
    const headers = {
      "X-Timestamp": "1795594511",
      "X-Signature-V2": "673b4357d40e62ea79efb07a9278626d38f23bdbed4431d103f8fedd41d26c45",
    };
    expect((await verifyAlertWebhook(TEST_BODY, headers, SECRET)).alert_id).toBe(
      "alt_0000000000000012",
    );
  });

  it("signs the UTF-8 bytes of a body with non-ASCII text, which Didit sends unescaped", async () => {
    const body = TEST_BODY.replace("}", ',"organization":{"id":"x","name":"Café Zürich 🚀"}}');
    const alert = await verifyAlertWebhook(body, signed(body), SECRET);
    expect(alert.organization).toHaveProperty("name", "Café Zürich 🚀");
    // The same text with ASCII escapes is different bytes.
    const escaped = body.replace("é", "\\u00e9");
    expect(await reasonOf(verifyAlertWebhook(escaped, signed(body), SECRET))).toBe(
      "invalid_signature",
    );
  });

  it("refuses a body with one changed byte", async () => {
    const headers = signed(TEST_BODY);
    expect(await reasonOf(verifyAlertWebhook(TEST_BODY.replace("12", "13"), headers, SECRET))).toBe(
      "invalid_signature",
    );
    // Re-encoding the JSON changes the bytes, so the signature no longer matches.
    const reformatted = JSON.stringify(JSON.parse(TEST_BODY), null, 2);
    expect(await reasonOf(verifyAlertWebhook(reformatted, headers, SECRET))).toBe(
      "invalid_signature",
    );
  });

  it("refuses a wrong signature, a wrong secret and a secret without its whsec_ prefix", async () => {
    const headers = signed(TEST_BODY);
    for (const bad of ["0".repeat(64), headers["X-Signature-V2"]!.toUpperCase(), "nothex"]) {
      expect(
        await reasonOf(
          verifyAlertWebhook(TEST_BODY, { ...headers, "X-Signature-V2": bad }, SECRET),
        ),
      ).toBe("invalid_signature");
    }
    expect(await reasonOf(verifyAlertWebhook(TEST_BODY, headers, "whsec_other"))).toBe(
      "invalid_signature",
    );
    expect(
      await reasonOf(verifyAlertWebhook(TEST_BODY, headers, SECRET.slice("whsec_".length))),
    ).toBe("invalid_signature");
  });

  it("refuses a signature made for another timestamp", async () => {
    const headers = { ...signed(TEST_BODY, NOW - 1), "X-Timestamp": String(NOW) };
    expect(await reasonOf(verifyAlertWebhook(TEST_BODY, headers, SECRET))).toBe(
      "invalid_signature",
    );
  });

  it("accepts either secret of a list", async () => {
    const headers = signed(TEST_BODY);
    expect(
      (await verifyAlertWebhook(TEST_BODY, headers, ["whsec_other", SECRET])).webhook_type,
    ).toBe("alert.test");
  });

  it("needs X-Signature-V2 and ignores the verification webhook signature headers", async () => {
    const { "X-Signature-V2": v2, ...rest } = signed(TEST_BODY);
    expect(await reasonOf(verifyAlertWebhook(TEST_BODY, rest, SECRET))).toBe("missing_signature");
    expect(
      await reasonOf(verifyAlertWebhook(TEST_BODY, { ...rest, "X-Signature-V2": "" }, SECRET)),
    ).toBe("missing_signature");
    expect(
      await reasonOf(
        verifyAlertWebhook(
          TEST_BODY,
          { ...rest, "X-Signature": v2!, "X-Signature-V2-Previous": v2! },
          SECRET,
        ),
      ),
    ).toBe("missing_signature");
  });

  it.each(["X-Timestamp", "X-Signature-V2"])(
    "rejects duplicate %s across adapters",
    async (name) => {
      const headers = signed(TEST_BODY);
      const value = headers[name]!;
      const entries = Object.entries(headers) as [string, string][];
      entries.push([name.toLowerCase(), value]);
      for (const adapter of [
        new Headers(entries),
        entries,
        Object.fromEntries(entries),
        { ...headers, [name]: [value, value] },
      ]) {
        expect(await reasonOf(verifyAlertWebhook(TEST_BODY, adapter, SECRET))).toBe(
          name === "X-Timestamp" ? "missing_timestamp" : "invalid_signature",
        );
      }
    },
  );

  it("reads headers in any letter case and from a Headers object", async () => {
    const headers = signed(TEST_BODY);
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    expect((await verifyAlertWebhook(TEST_BODY, lower, SECRET)).webhook_type).toBe("alert.test");
    expect((await verifyAlertWebhook(TEST_BODY, new Headers(headers), SECRET)).webhook_type).toBe(
      "alert.test",
    );
  });
});

describe("timestamp", () => {
  it("accepts the tolerance edge in both directions and refuses one second beyond", async () => {
    for (const ts of [NOW - 300, NOW + 300]) {
      expect(
        (await verifyAlertWebhook(TEST_BODY, signed(TEST_BODY, ts), SECRET)).webhook_type,
      ).toBe("alert.test");
    }
    for (const ts of [NOW - 301, NOW + 301]) {
      expect(await reasonOf(verifyAlertWebhook(TEST_BODY, signed(TEST_BODY, ts), SECRET))).toBe(
        "timestamp_out_of_tolerance",
      );
    }
  });

  it("checks digit-only timestamps by value and signs the original text", async () => {
    expect(
      await reasonOf(verifyAlertWebhook(TEST_BODY, signed(TEST_BODY, "9".repeat(21)), SECRET)),
    ).toBe("timestamp_out_of_tolerance");
    const padded = String(NOW).padStart(25, "0");
    expect(
      (await verifyAlertWebhook(TEST_BODY, signed(TEST_BODY, padded), SECRET)).webhook_type,
    ).toBe("alert.test");
  });

  it("uses a custom tolerance", async () => {
    const headers = signed(TEST_BODY, NOW - 60);
    expect(await reasonOf(verifyAlertWebhook(TEST_BODY, headers, SECRET, { tolerance: 30 }))).toBe(
      "timestamp_out_of_tolerance",
    );
    expect(
      (await verifyAlertWebhook(TEST_BODY, headers, SECRET, { tolerance: 60 })).webhook_type,
    ).toBe("alert.test");
  });

  it("refuses a missing or malformed X-Timestamp", async () => {
    const { "X-Timestamp": _ts, ...rest } = signed(TEST_BODY);
    expect(await reasonOf(verifyAlertWebhook(TEST_BODY, rest, SECRET))).toBe("missing_timestamp");
    for (const bad of ["", "abc", "1795594511.0", "-1795594511", "1e9"]) {
      expect(
        await reasonOf(verifyAlertWebhook(TEST_BODY, { ...rest, "X-Timestamp": bad }, SECRET)),
      ).toBe("missing_timestamp");
    }
  });

  it("checks the timestamp before the signature and the signature before parsing", async () => {
    // A stale attempt with a bad signature and a body that is not JSON: the timestamp fails first.
    const stale = { "X-Timestamp": String(NOW - 3600), "X-Signature-V2": "0".repeat(64) };
    expect(await reasonOf(verifyAlertWebhook("not json", stale, SECRET))).toBe(
      "timestamp_out_of_tolerance",
    );
    // A fresh attempt with a bad signature and a body that is not JSON: the signature fails next.
    const fresh = { "X-Timestamp": String(NOW), "X-Signature-V2": "0".repeat(64) };
    expect(await reasonOf(verifyAlertWebhook("not json", fresh, SECRET))).toBe("invalid_signature");
  });
});

describe("headers as received", () => {
  it("rejects nonbreaking spaces preserved by Fetch Headers", async () => {
    const headers = new Headers(signed(TEST_BODY));
    headers.set("X-Timestamp", `\u00a0${NOW}`);
    expect(await reasonOf(verifyAlertWebhook(TEST_BODY, headers, SECRET))).toBe(
      "missing_timestamp",
    );
  });

  it("does not trim X-Timestamp or X-Signature-V2", async () => {
    const headers = signed(TEST_BODY);
    for (const ts of [` ${NOW}`, `${NOW} `, `${NOW}\t`, `\u00a0${NOW}`]) {
      expect(
        await reasonOf(verifyAlertWebhook(TEST_BODY, { ...headers, "X-Timestamp": ts }, SECRET)),
      ).toBe("missing_timestamp");
    }
    const sig = headers["X-Signature-V2"]!;
    for (const bad of [` ${sig}`, `${sig} `, `${sig}\n`, " "]) {
      expect(
        await reasonOf(
          verifyAlertWebhook(TEST_BODY, { ...headers, "X-Signature-V2": bad }, SECRET),
        ),
      ).toBe("invalid_signature");
    }
  });

  it("refuses a malformed signature: uppercase, short, long or not hex", async () => {
    const headers = signed(TEST_BODY);
    const sig = headers["X-Signature-V2"]!;
    for (const bad of [
      sig.toUpperCase(),
      sig.slice(1),
      `${sig}0`,
      `${sig.slice(1)}g`,
      `sha256=${sig}`,
    ]) {
      expect(
        await reasonOf(
          verifyAlertWebhook(TEST_BODY, { ...headers, "X-Signature-V2": bad }, SECRET),
        ),
      ).toBe("invalid_signature");
    }
  });

  it("checks the headers before it reads a body string that has no UTF-8 bytes", async () => {
    const body = '{"webhook_type":"alert.test","title":"\ud800"}';
    const sig = "0".repeat(64);
    expect(await reasonOf(verifyAlertWebhook(body, { "X-Signature-V2": sig }, SECRET))).toBe(
      "missing_timestamp",
    );
    expect(
      await reasonOf(
        verifyAlertWebhook(
          body,
          { "X-Timestamp": String(NOW - 301), "X-Signature-V2": sig },
          SECRET,
        ),
      ),
    ).toBe("timestamp_out_of_tolerance");
    expect(await reasonOf(verifyAlertWebhook(body, { "X-Timestamp": String(NOW) }, SECRET))).toBe(
      "missing_signature",
    );
    expect(
      await reasonOf(
        verifyAlertWebhook(body, { "X-Timestamp": String(NOW), "X-Signature-V2": sig }, SECRET),
      ),
    ).toBe("invalid_signature");
  });
});

describe("payload", () => {
  it("refuses a signed body that is not a JSON object with a webhook_type", async () => {
    for (const body of [
      "not json",
      "[]",
      "null",
      '"alert.test"',
      '{"alert_id":"alt_0000000000000001"}',
      '{"webhook_type":7}',
    ]) {
      expect(await reasonOf(verifyAlertWebhook(body, signed(body), SECRET))).toBe(
        "invalid_payload",
      );
    }
    const invalidUtf8 = new Uint8Array([0x7b, 0xff, 0x7d]);
    expect(await reasonOf(verifyAlertWebhook(invalidUtf8, signed(invalidUtf8), SECRET))).toBe(
      "invalid_payload",
    );
  });

  it("exposes exact authenticated digits alongside the parsed number", async () => {
    const fixture = EXAMPLES.find((example) => example.webhook_type === "alert.test")!;
    const body = fixture.body.replace('"data":{', '"data":{"future_id":9007199254740993,');
    const alert = await verifyAlertWebhook(body, signed(body), SECRET);
    expect(alert.data).toHaveProperty("future_id", Number("9007199254740993"));
    expect(alert[alertRawJson]).toBe(body);
  });

  it("requires narrowing even for a known alert with missing or malformed fields", async () => {
    for (const data of ["", ',"data":false']) {
      const body = TEST_BODY.slice(0, -1) + data + "}";
      const alert = await verifyAlertWebhook(body, signed(body), SECRET);
      if (alert.webhook_type === "alert.test") {
        expectTypeOf(alert.data).toBeUnknown();
        expectTypeOf(alert.organization).toBeUnknown();
        expect(alert.data).toBe(data ? false : undefined);
      }
    }
  });

  it("keeps unknown alert types and unknown data keys as sent", async () => {
    const body = JSON.stringify({
      alert_id: "alt_00000000000000ff",
      created_at: NOW,
      data: { event: "future_event", label: "Thing", value: "#1", extra: { nested: true } },
      new_field: "kept",
      organization: { id: "00000000-0000-4000-8000-000000000001", name: "" },
      severity: "emergency",
      subtitle: "",
      title: "Future alert",
      url: "https://business.didit.me/console",
      webhook_type: "alert.future.kind",
    });
    const alert = await verifyAlertWebhook(body, signed(body), SECRET);
    expect(alert.webhook_type).toBe("alert.future.kind");
    expect(alert.data).toHaveProperty("extra", { nested: true });
    expect(alert.new_field).toBe("kept");
    expect(describeAlert(alert)).toBe("unknown alert.future.kind");

    const known = EXAMPLES.find((e) => e.webhook_type === "alert.test")!;
    const extended = JSON.parse(known.body) as Record<string, Record<string, unknown>>;
    extended.data!.added_later = 1;
    const extendedBody = JSON.stringify(extended);
    const test = await verifyAlertWebhook(extendedBody, signed(extendedBody), SECRET);
    expect(test.data).toHaveProperty("added_later", 1);
  });
});

describe("alerts and verification webhooks are separate", () => {
  it("refuses a verification webhook delivery", async () => {
    const { body, headers } = delivery(payload({ timestamp: NOW, created_at: NOW }), SECRET);
    expect(await reasonOf(verifyAlertWebhook(body, headers, SECRET))).toBe("invalid_signature");
  });

  it("an alert does not pass the verification webhook verifier", async () => {
    expect(await reasonOf(verifyWebhook(TEST_BODY, signed(TEST_BODY), SECRET))).toBe(
      "missing_timestamp",
    );
  });
});

describe("entry points and configuration", () => {
  it("is on webhooks, on the client and standalone", async () => {
    expect(webhooks.verifyAlert).toBe(verifyAlertWebhook);
    const headers = signed(TEST_BODY);
    const resource = new WebhookHelpers(new APIClient({ apiKey: "test" }));
    expect((await resource.verifyAlert(TEST_BODY, headers, SECRET)).webhook_type).toBe(
      "alert.test",
    );
    const didit = new Didit({ apiKey: "test" });
    expect((await didit.webhooks.verifyAlert(TEST_BODY, headers, SECRET)).webhook_type).toBe(
      "alert.test",
    );
  });

  it("throws ConfigurationError for an empty secret or a bad tolerance", async () => {
    const headers = signed(TEST_BODY);
    await expect(verifyAlertWebhook(TEST_BODY, headers, "")).rejects.toBeInstanceOf(
      ConfigurationError,
    );
    await expect(
      verifyAlertWebhook(TEST_BODY, headers, SECRET, { tolerance: Number.NaN }),
    ).rejects.toBeInstanceOf(ConfigurationError);
  });

  it("throws TypeError for a parsed body", async () => {
    await expect(
      verifyAlertWebhook(JSON.parse(TEST_BODY) as unknown as string, signed(TEST_BODY), SECRET),
    ).rejects.toBeInstanceOf(TypeError);
  });
});

/** Narrow the discriminator before reading a known field. */
function describeAlert(alert: AlertEvent): string {
  const data = alert.data;
  switch (alert.webhook_type) {
    case "alert.service.degraded":
      if (
        typeof data === "object" &&
        data !== null &&
        "service" in data &&
        typeof data.service === "string"
      )
        return "degraded " + data.service;
      break;
    case "alert.service.recovered":
      if (
        typeof data === "object" &&
        data !== null &&
        "duration_minutes" in data &&
        typeof data.duration_minutes === "number"
      )
        return "recovered after " + data.duration_minutes;
      break;
    default:
      return "unknown " + alert.webhook_type;
  }
  return alert.webhook_type;
}

it("reads checked service fields from published examples", async () => {
  const seen = [];
  for (const { body } of EXAMPLES)
    seen.push(describeAlert(await verifyAlertWebhook(body, signed(body), SECRET)));
  expect(seen).toContain("recovered after 15");
  expect(seen).toContain("degraded service_aml_screening");
});
