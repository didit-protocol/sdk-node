// Alert webhooks (docs/DESIGN.md section 9.5): the team alerts Didit sends to
// an Alert webhook destination, typed as a union on `webhook_type`, and their
// own signature check.
//
// Alerts are not verification webhooks. Their `X-Signature-V2` is the HMAC of
// `X-Timestamp + "." + raw body`, keyed with the full `whsec_` secret; they carry
// no body `timestamp` and no other signature header. So `verifyWebhook` cannot
// check them, and `verifyAlertWebhook` checks nothing else.
//
// Narrowing works as for verification events (see the top of events.ts): the
// twelve known alerts declare `webhook_type` as a literal and UnknownAlert reads
// it through an index signature, so `case "alert.test":` narrows to TestAlert.

import { WebhookVerificationError } from "../core/errors.js";
import { hasLoneSurrogate } from "./canonical.js";
import { decodeUtf8 } from "./json.js";
import {
  checkTolerance,
  Keys,
  matches,
  normaliseHeaders,
  normaliseSecrets,
  rawBodyBytes,
  type WebhookHeaders,
  type WebhookSecret,
} from "./verify.js";

/** Severity of an alert. */
export type AlertSeverity = "info" | "warning" | "critical" | (string & {});

/** The organization the alert belongs to. */
export interface AlertOrganization {
  /** Organization ID (a UUID). */
  id: string;
  /** Organization name; may be empty. */
  name: string;
  [key: string]: unknown;
}

/** What the alert is about. Keys this version of the SDK does not describe are kept as sent. */
export interface AlertData<E extends string = string> {
  /** The event key, for example `session_in_review`. */
  event: E;
  /** English label of the item or value the alert concerns, for example `Session`. */
  label: string;
  /** Display value of the labeled item, for example `#1042`. */
  value: string;
  [key: string]: unknown;
}

/** `data` of `alert.billing.autorefill_failed`. */
export interface BillingAutorefillFailedAlertData extends AlertData<"auto_refill_failed"> {
  /** `true` when auto-refill is now paused until the card is updated. */
  paused?: boolean;
}

/** `data` of `alert.service.degraded` and `alert.service.recovered`. */
export interface ServiceStatusAlertData<E extends string = string> extends AlertData<E> {
  /** Service key from `GET /v3/status/`. */
  service: string;
  status: "degraded" | "down" | "recovered" | (string & {});
  /** Incident ID from `GET /v3/status/`. */
  incident_id: string;
  /** English service name. */
  service_name: string;
  /** Incident state; a resolved incident keeps the last state it had. */
  state: "degraded" | "down" | (string & {});
  /** Affected scope, such as a registry; may be empty. */
  affected: string;
  /** Affected country in English; may be empty. */
  country_name: string;
  /** When the incident started (ISO 8601 date-time, as sent). */
  started_at: string;
  /** When the incident ended (ISO 8601 date-time, as sent); null while it is open. */
  resolved_at: string | null;
  /** Whole minutes from start to recovery; null while the incident is open. */
  duration_minutes: number | null;
  /** English incident headline. */
  title: string;
  /** English incident description. */
  body: string;
}

/** Fields on every alert. */
export interface AlertEventBase {
  /** `alt_` and 16 hex digits; every retry carries the same ID, so use it to deduplicate. */
  alert_id: string;
  /** Unix seconds when Didit created the alert; the same on every retry. */
  created_at: number;
  severity: AlertSeverity;
  organization: AlertOrganization;
  /** Short English headline. */
  title: string;
  /** English explanation; may be empty. */
  subtitle: string;
  data: AlertData;
  /** Link to the related page in the Didit console. */
  url: string;
  /** Fields this version of the SDK does not describe are kept as sent. */
  [key: string]: unknown;
}

/** `alert.verification.in_review`: a verification was completed and flagged for manual review. */
export interface VerificationInReviewAlert extends AlertEventBase {
  webhook_type: "alert.verification.in_review";
  severity: "warning";
  data: AlertData<"session_in_review">;
}

/** `alert.business_verification.in_review`: a business verification needs manual review. */
export interface BusinessVerificationInReviewAlert extends AlertEventBase {
  webhook_type: "alert.business_verification.in_review";
  severity: "warning";
  data: AlertData<"business_session_in_review">;
}

/** `alert.transaction.held`: transaction monitoring rules flagged a transaction for review. */
export interface TransactionHeldAlert extends AlertEventBase {
  webhook_type: "alert.transaction.held";
  severity: "warning";
  data: AlertData<"transaction_in_review">;
}

/** `alert.aml.monitoring_hit`: ongoing AML monitoring found a new hit. */
export interface AmlMonitoringHitAlert extends AlertEventBase {
  webhook_type: "alert.aml.monitoring_hit";
  severity: "warning";
  data: AlertData<"aml_ongoing_hit">;
}

/** `alert.billing.low_balance`: the balance dropped below the threshold you set. */
export interface BillingLowBalanceAlert extends AlertEventBase {
  webhook_type: "alert.billing.low_balance";
  severity: "warning";
  data: AlertData<"low_balance">;
}

/** `alert.billing.bank_connections_ending`: ongoing bank connections end unless the coming month is paid. */
export interface BillingBankConnectionsEndingAlert extends AlertEventBase {
  webhook_type: "alert.billing.bank_connections_ending";
  severity: "critical";
  data: AlertData<"bank_connections_ending">;
}

/** `alert.billing.autorefill_failed`: an automatic top-up failed because the card was declined. */
export interface BillingAutorefillFailedAlert extends AlertEventBase {
  webhook_type: "alert.billing.autorefill_failed";
  severity: "critical";
  data: BillingAutorefillFailedAlertData;
}

/** `alert.billing.backup_card_charged`: a declined automatic charge was paid with a backup card. */
export interface BillingBackupCardChargedAlert extends AlertEventBase {
  webhook_type: "alert.billing.backup_card_charged";
  severity: "warning";
  data: AlertData<"backup_card_charged">;
}

/** `alert.webhook.delivery_failing`: deliveries to one of your verification webhook endpoints are failing. */
export interface WebhookDeliveryFailingAlert extends AlertEventBase {
  webhook_type: "alert.webhook.delivery_failing";
  severity: "warning";
  data: AlertData<"webhook_delivery_failure">;
}

/** `alert.service.degraded`: a service your organization uses is degraded or down. */
export interface ServiceDegradedAlert extends AlertEventBase {
  webhook_type: "alert.service.degraded";
  severity: "critical";
  data: ServiceStatusAlertData<"service_status_down"> & {
    status: "degraded" | "down" | (string & {});
    resolved_at: null;
    duration_minutes: null;
  };
}

/** `alert.service.recovered`: that service is back to normal. */
export interface ServiceRecoveredAlert extends AlertEventBase {
  webhook_type: "alert.service.recovered";
  severity: "info";
  data: ServiceStatusAlertData<"service_status_recovered"> & {
    status: "recovered";
    resolved_at: string;
    duration_minutes: number;
  };
}

/** `alert.test`: someone clicked Send test on the destination. */
export interface TestAlert extends AlertEventBase {
  webhook_type: "alert.test";
  severity: "info";
  data: AlertData<"test">;
}

/**
 * An alert type this version of the SDK has no typed alert for. Every field of
 * the body is there as sent; `webhook_type` holds its type.
 */
// A Record type would not be the interface member the narrowing relies on.
// eslint-disable-next-line @typescript-eslint/consistent-indexed-object-style
export interface UnknownAlert extends AlertEventBase {
  /** `webhook_type`: read through an index signature on purpose (see the top of this file). */
  [key: `webhook_type${string}`]: string;
}

/** Every alert type this version of the SDK knows. */
export type KnownAlertEvent =
  | VerificationInReviewAlert
  | BusinessVerificationInReviewAlert
  | TransactionHeldAlert
  | AmlMonitoringHitAlert
  | BillingLowBalanceAlert
  | BillingBankConnectionsEndingAlert
  | BillingAutorefillFailedAlert
  | BillingBackupCardChargedAlert
  | WebhookDeliveryFailingAlert
  | ServiceDegradedAlert
  | ServiceRecoveredAlert
  | TestAlert;

/** A verified alert; narrow it with `switch (alert.webhook_type)`. */
export type AlertEvent = KnownAlertEvent | UnknownAlert;

/** Options of {@link verifyAlertWebhook}. */
export interface VerifyAlertWebhookOptions {
  /**
   * How far, in seconds, `X-Timestamp` may be from now in either direction
   * (inclusive). Default 300.
   */
  tolerance?: number;
}

const SIGNATURE_HEADER = "x-signature-v2";
const TIMESTAMP_HEADER = /^[0-9]{1,20}$/;
const SIGNATURE = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();
const USAGE =
  "verifyAlertWebhook needs the raw request body as a string, Uint8Array or ArrayBuffer.";

function invalidSignature(): WebhookVerificationError {
  return new WebhookVerificationError(
    "invalid_signature",
    "The alert signature does not match the secret.",
  );
}

/**
 * Verify an alert webhook delivery and return its typed alert.
 *
 * Pass the exact request body (a string, `Uint8Array` or `ArrayBuffer`), the
 * request headers and the Alert webhook destination's full signing secret,
 * including its `whsec_` prefix. Both headers are checked exactly as received,
 * with no trimming, before the body is read. In this order: `X-Timestamp` must be unix
 * seconds (`missing_timestamp`) within `tolerance` seconds of now
 * (`timestamp_out_of_tolerance`); `X-Signature-V2` must be present
 * (`missing_signature`) and equal, compared in constant time, to the lowercase hex
 * HMAC-SHA256 of `X-Timestamp + "." + raw body` (`invalid_signature`). Only
 * then is the body parsed; it must be a JSON object with a string
 * `webhook_type` (`invalid_payload`).
 *
 * This is not `verifyWebhook`: a verification webhook does not pass here,
 * and an alert does not pass there. Unknown alert types and `data` keys are
 * returned as sent.
 *
 * Throws a `WebhookVerificationError` (see its `reason`) for anything the
 * request carries, and a `ConfigurationError` for a missing or empty secret or
 * an invalid tolerance.
 */
export async function verifyAlertWebhook(
  rawBody: string | Uint8Array | ArrayBuffer,
  headers: WebhookHeaders,
  secret: WebhookSecret,
  options: VerifyAlertWebhookOptions = {},
): Promise<AlertEvent> {
  const keys = new Keys(normaliseSecrets(secret));
  const tolerance = checkTolerance(options.tolerance);
  if (
    typeof rawBody !== "string" &&
    !(rawBody instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(rawBody)
  ) {
    throw new TypeError(USAGE);
  }
  // The headers exactly as received: no trimming, so " 1795594511" is malformed.
  const received = normaliseHeaders(headers, false);

  const timestamp = received.get("x-timestamp");
  if (timestamp === undefined || !TIMESTAMP_HEADER.test(timestamp)) {
    throw new WebhookVerificationError(
      "missing_timestamp",
      "The alert has no X-Timestamp header in unix seconds.",
    );
  }
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > tolerance) {
    throw new WebhookVerificationError(
      "timestamp_out_of_tolerance",
      `The alert timestamp is more than ${tolerance} seconds away from now; it may be a replay.`,
    );
  }
  const signature = received.get(SIGNATURE_HEADER);
  if (!signature) {
    throw new WebhookVerificationError(
      "missing_signature",
      "The alert has no X-Signature-V2 header.",
    );
  }
  // Malformed signatures and text that has no UTF-8 bytes (a lone surrogate)
  // can match nothing: refuse them before the body is copied.
  if (!SIGNATURE.test(signature) || (typeof rawBody === "string" && hasLoneSurrogate(rawBody))) {
    throw invalidSignature();
  }
  const bytes = rawBodyBytes(rawBody, USAGE);
  const prefix = encoder.encode(`${timestamp}.`);
  const message = new Uint8Array(prefix.length + bytes.length);
  message.set(prefix);
  message.set(bytes, prefix.length);
  if (!(await matches(message, keys, [signature]))) throw invalidSignature();

  let body: unknown;
  try {
    body = JSON.parse(decodeUtf8(bytes));
  } catch (error) {
    if (error instanceof WebhookVerificationError) throw error;
    throw new WebhookVerificationError("invalid_payload", "The alert body is not valid JSON.");
  }
  if (
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    typeof (body as Record<string, unknown>).webhook_type !== "string"
  ) {
    throw new WebhookVerificationError(
      "invalid_payload",
      "The alert body is not a JSON object with a webhook_type.",
    );
  }
  return body as AlertEvent;
}
