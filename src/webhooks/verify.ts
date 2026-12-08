// Webhook signature verification (docs/DESIGN.md section 9.3). The behaviour
// mirrors the reference SDK (sdk-python, didit/webhooks/_verify.py): the same
// checks in the same order, with the same reasons.

import { ConfigurationError, WebhookVerificationError } from "../core/errors.js";
import { webCrypto } from "../core/runtime.js";
import {
  canonicalJsonWithin,
  encodeUtf8SurrogatePass,
  hasLoneSurrogate,
  integerLiteralString,
  isPlainObject,
  pyFloatRepr,
} from "./canonical.js";
import { parseEvent, type WebhookEvent, type WebhookVerifiedBy } from "./events.js";
import {
  decodeUtf8,
  isJsonObject,
  LosslessNumber,
  MAX_DEPTH,
  parseJson,
  type JsonObject,
  type JsonValue,
} from "./json.js";

/** How far, in seconds, the signed timestamp may be from now unless `tolerance` says otherwise. */
export const DEFAULT_WEBHOOK_TOLERANCE = 300;

/**
 * The request headers: a Fetch `Headers` object, a Node.js or Express
 * `req.headers` record (any letter case, array values use their first
 * element), or an iterable of `[name, value]` pairs. Names are matched
 * case-insensitively, values are trimmed, and an empty signature header counts
 * as absent.
 */
export type WebhookHeaders =
  | Headers
  | Iterable<readonly [string, string]>
  | Readonly<Record<string, string | readonly string[] | undefined>>;

/** The destination's signing secret, or several during a secret rotation. */
export type WebhookSecret = string | readonly string[];

/** Options of {@link verifyWebhook}. */
export interface VerifyWebhookOptions {
  /**
   * How far, in seconds, the signed timestamp may be from now in either
   * direction (inclusive). Default 300.
   */
  tolerance?: number;
  /**
   * Also accept the deprecated `X-Signature-Simple` (and its `-Previous`). It
   * signs only the timestamp, session_id, status and webhook_type, so an event
   * it verifies has `bodyAuthenticated === false`: re-fetch the record from
   * the API before acting on it. Default false.
   */
  allowSimple?: boolean;
}

/** Options of {@link verifyWebhookParsed}. */
export interface VerifyWebhookParsedOptions {
  /** See {@link VerifyWebhookOptions.tolerance}. */
  tolerance?: number;
}

const TIMESTAMP_HEADER = /^[0-9]{1,20}$/;
// The characters Python's str.strip() removes (the code points where str.isspace() is true).
const PY_WHITESPACE = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001,
  0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f,
  0x205f, 0x3000,
]);

/** `s.strip()` in Python, which differs from String#trim (U+001C to U+001F, U+0085, U+FEFF). */
function pyStrip(s: string): string {
  const len = s.length;
  if (len === 0) return s;
  const first = s.charCodeAt(0);
  const last = s.charCodeAt(len - 1);
  // Fast path: printable ASCII without leading/trailing whitespace (almost all real headers).
  if (first > 0x20 && first < 0x85 && last > 0x20 && last < 0x85) return s;
  let start = 0;
  let end = len;
  while (start < end && PY_WHITESPACE.has(s.charCodeAt(start))) start++;
  while (end > start && PY_WHITESPACE.has(s.charCodeAt(end - 1))) end--;
  return start === 0 && end === len ? s : s.slice(start, end);
}

const encoder = new TextEncoder();

<<<<<<< HEAD
/**
 * Header names in lower case, each with its first value. Values are stripped
 * like Python's `str.strip()` unless `strip` is false (alert webhooks read
 * their headers exactly as received).
 */
export function normaliseHeaders(headers: WebhookHeaders, strip = true): Map<string, string> {
  const out = new Map<string, string>();
  const add = (name: unknown, value: unknown): void => {
    if (typeof name !== "string") return;
    const key = name.toLowerCase();
    // The first occurrence of a name wins, as in the reference (dict.setdefault).
    if (out.has(key)) return;
    let first: unknown = value;
    if (Array.isArray(first)) first = first.length ? (first[0] as unknown) : "";
    if (first === undefined || first === null) return;
    if (typeof first !== "string" && typeof first !== "number") return;
    out.set(key, strip ? pyStrip(String(first)) : String(first));
  };
=======
interface ExtractedHeaders {
  timestamp: string | undefined;
  sig: string | undefined;
  sigPrev: string | undefined;
  sigV2: string | undefined;
  sigV2Prev: string | undefined;
  sigSimple: string | undefined;
  sigSimplePrev: string | undefined;
}

function normaliseHeaderValue(value: unknown): string | undefined {
  let first: unknown = value;
  if (Array.isArray(first)) first = first.length ? (first[0] as unknown) : "";
  if (first === undefined || first === null) return undefined;
  if (typeof first !== "string" && typeof first !== "number") return undefined;
  return pyStrip(String(first));
}

function extractHeaders(headers: WebhookHeaders): ExtractedHeaders {
>>>>>>> origin/main
  if (typeof headers !== "object" || (headers as unknown) === null) {
    throw new TypeError(
      "headers must be a Headers object, a record of header values or an iterable of [name, value] pairs.",
    );
  }
  if (headers instanceof Headers) {
    const get = (name: string): string | undefined => {
      const value = headers.get(name);
      return value === null ? undefined : pyStrip(value);
    };
    return {
      timestamp: get("x-timestamp"),
      sig: get("x-signature"),
      sigPrev: get("x-signature-previous"),
      sigV2: get("x-signature-v2"),
      sigV2Prev: get("x-signature-v2-previous"),
      sigSimple: get("x-signature-simple"),
      sigSimplePrev: get("x-signature-simple-previous"),
    };
  }
  const out: ExtractedHeaders = {
    timestamp: undefined,
    sig: undefined,
    sigPrev: undefined,
    sigV2: undefined,
    sigV2Prev: undefined,
    sigSimple: undefined,
    sigSimplePrev: undefined,
  };
  const assign = (name: unknown, value: unknown): void => {
    if (typeof name !== "string" || name.length < 11) return;
    // Every webhook header starts with "x-" / "X-".
    const first = name.charCodeAt(0);
    if (first !== 0x78 && first !== 0x58) return;
    const key = name.toLowerCase();
    // The first occurrence of a name wins, as in the reference (dict.setdefault).
    switch (key) {
      case "x-timestamp":
        out.timestamp ??= normaliseHeaderValue(value);
        return;
      case "x-signature":
        out.sig ??= normaliseHeaderValue(value);
        return;
      case "x-signature-previous":
        out.sigPrev ??= normaliseHeaderValue(value);
        return;
      case "x-signature-v2":
        out.sigV2 ??= normaliseHeaderValue(value);
        return;
      case "x-signature-v2-previous":
        out.sigV2Prev ??= normaliseHeaderValue(value);
        return;
      case "x-signature-simple":
        out.sigSimple ??= normaliseHeaderValue(value);
        return;
      case "x-signature-simple-previous":
        out.sigSimplePrev ??= normaliseHeaderValue(value);
        return;
      default:
        return;
    }
  };
  if (Symbol.iterator in headers) {
    for (const pair of headers as Iterable<unknown>) {
      if (!Array.isArray(pair)) {
        throw new TypeError("headers must be an iterable of [name, value] pairs.");
      }
      assign(pair[0], pair[1]);
    }
  } else {
    const record = headers as Record<string, unknown>;
    for (const name in record) {
      if (Object.prototype.hasOwnProperty.call(record, name)) assign(name, record[name]);
    }
  }
  return out;
}

export function normaliseSecrets(secret: unknown): string[] {
  if (secret === undefined || secret === null) {
    throw new ConfigurationError(
      `No webhook secret (${String(secret)}); copy it from the webhook destination in the console, for example into DIDIT_WEBHOOK_SECRET.`,
    );
  }
  if (secret instanceof ArrayBuffer || ArrayBuffer.isView(secret)) {
    throw new ConfigurationError("The webhook secret must be a string, not bytes.");
  }
  let items: unknown[];
  if (typeof secret === "string") {
    items = [secret];
  } else if (typeof secret === "object" && Symbol.iterator in secret) {
    items = Array.from(secret as Iterable<unknown>);
  } else {
    throw new ConfigurationError("The webhook secret must be a string or an array of strings.");
  }
  if (items.some((s) => typeof s !== "string")) {
    throw new ConfigurationError("Every webhook secret must be a string.");
  }
  const secrets = items as string[];
  if (!secrets.length || secrets.some((s) => !s)) {
    throw new ConfigurationError(
      "The webhook secret is empty; copy it from the webhook destination in the console.",
    );
  }
  if (secrets.some(hasLoneSurrogate)) {
    throw new ConfigurationError("The webhook secret is not valid Unicode text.");
  }
  return secrets;
}

export function checkTolerance(tolerance: unknown): number {
  if (tolerance === undefined) return DEFAULT_WEBHOOK_TOLERANCE;
  // `!(x >= 0)` also refuses NaN, which would otherwise switch the replay check off.
  if (typeof tolerance !== "number" || !(tolerance >= 0)) {
    throw new ConfigurationError("tolerance must be 0 or more seconds.");
  }
  return tolerance;
}

/** A body timestamp: its exact integer value and a double for the tolerance check. */
interface Timestamp {
  exact: bigint;
  approx: number;
}

function checkTimestamp(
  timestamp: Timestamp | null,
  header: string | undefined,
  tolerance: number,
): void {
  // Didit writes the timestamp as a JSON integer (integral floats are
  // shortened before signing), so anything else is not a Didit delivery.
  if (!timestamp) {
    throw new WebhookVerificationError(
      "missing_timestamp",
      "The webhook body has no integer timestamp.",
    );
  }
  // Present but empty is a mismatch, not absent, as in the reference.
  if (
    header !== undefined &&
    (!TIMESTAMP_HEADER.test(header) || BigInt(header) !== timestamp.exact)
  ) {
    throw new WebhookVerificationError(
      "timestamp_mismatch",
      "X-Timestamp does not match the timestamp in the webhook body.",
    );
  }
  const skew = Math.abs(Date.now() / 1000 - timestamp.approx);
  if (skew > tolerance) {
    throw new WebhookVerificationError(
      "timestamp_out_of_tolerance",
      `The webhook timestamp is more than ${tolerance} seconds away from now; it may be a replay.`,
    );
  }
}

function hexNibble(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

/** Decode a 64-char lowercase hex signature in one pass without substrings or regex, else `null`. */
function decodeHex64(candidate: string | undefined): Uint8Array<ArrayBuffer> | null {
  if (candidate?.length !== 64) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    const hi = hexNibble(candidate.charCodeAt(i * 2));
    const lo = hexNibble(candidate.charCodeAt(i * 2 + 1));
    if (hi < 0 || lo < 0) return null;
    bytes[i] = (hi << 4) | lo;
  }
  return bytes;
}

function decodePair(
  primary: string | undefined,
  previous: string | undefined,
): Uint8Array<ArrayBuffer>[] {
  const out: Uint8Array<ArrayBuffer>[] = [];
  const a = decodeHex64(primary);
  if (a) out.push(a);
  const b = decodeHex64(previous);
  if (b) out.push(b);
  return out;
}

// Bounded HMAC key cache per SubtleCrypto instance so repeated deliveries reuse
// imported CryptoKeys while arbitrary secrets cannot grow memory unboundedly.
const MAX_CACHED_KEYS = 64;
const KEY_CACHE = new WeakMap<SubtleCrypto, Map<string, Promise<CryptoKey>>>();

function importHmacKey(subtle: SubtleCrypto, secret: string): Promise<CryptoKey> {
  let cache = KEY_CACHE.get(subtle);
  if (!cache) {
    cache = new Map();
    KEY_CACHE.set(subtle, cache);
  }
  let entry = cache.get(secret);
  if (entry) return entry;
  if (cache.size >= MAX_CACHED_KEYS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  const map = cache;
  entry = subtle
    .importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
    .catch((error: unknown) => {
      map.delete(secret);
      throw error;
    });
  map.set(secret, entry);
  return entry;
}

/**
 * Whether one of `signatures` is the HMAC-SHA256 of `message` under one of
 * `secrets`. Only well-formed 32-byte signatures reach this function, and
 * `crypto.subtle.verify` compares in constant time.
 */
async function matchesSignatures(
  message: Uint8Array<ArrayBuffer>,
  secrets: readonly string[],
  signatures: readonly Uint8Array<ArrayBuffer>[],
): Promise<boolean> {
  if (!signatures.length) return false;
  const { subtle } = await webCrypto();
  for (const secret of secrets) {
    const key = await importHmacKey(subtle, secret);
    for (const signature of signatures) {
      if (await subtle.verify("HMAC", key, signature, message)) return true;
    }
  }
  return false;
}

// Slack for the canonical JSON of a re-encoded body (a proxy that writes `1e-7`
// for Didit's `1e-07` makes the canonical form longer than the body it passes on).
const CANONICAL_SLACK = 64 * 1024;

/**
 * Whether a well-formed `X-Signature-V2` candidate matches the canonical JSON
 * of `body`. The canonical text of a genuine delivery is never longer than the
 * body Didit sent, so it is built only up to `2 * size + 64 KiB` code units:
 * a body full of floats like `1e308` (each 309 digits once canonical) stops
 * there and fails as `invalid_signature` instead of costing gigabytes.
 */
async function matchesCanonical(
  body: unknown,
  size: number,
  secrets: readonly string[],
  signatures: readonly Uint8Array<ArrayBuffer>[],
): Promise<boolean> {
<<<<<<< HEAD
  if (!wellFormed(candidates).length) return false;
  const canonical = canonicalJsonWithin(body, 2 * size + CANONICAL_SLACK);
  return canonical !== undefined && matches(encodeUtf8SurrogatePass(canonical), keys, candidates);
}

/** The length of `value` as JSON text, the size its canonical JSON is measured against. */
function jsonLength(value: Record<string, unknown>): number {
  try {
    return JSON.stringify(value).length;
  } catch {
    // A bigint (or anything else JSON.stringify refuses): measure it as its digits.
    try {
      return JSON.stringify(value, (_key, item: unknown) =>
        typeof item === "bigint" ? item.toString() : item,
      ).length;
    } catch {
      // A cycle; canonicalJson refuses it as invalid_payload.
      return 0;
    }
  }
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return bytes;
}

/** HMAC keys for the secrets, imported once and only when a well-formed signature needs them. */
export class Keys {
  private keys: Promise<CryptoKey[]> | undefined;

  constructor(private readonly secrets: readonly string[]) {}

  get(): Promise<CryptoKey[]> {
    this.keys ??= (async () => {
      const { subtle } = await webCrypto();
      return Promise.all(
        this.secrets.map((secret) =>
          subtle.importKey(
            "raw",
            encoder.encode(secret),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["verify"],
          ),
        ),
      );
    })();
    return this.keys;
  }
}

/**
 * Whether one of `candidates` is the HMAC-SHA256 of `message` under one of the
 * keys. Only 64-character lowercase hex values are compared, and
 * `crypto.subtle.verify` compares in constant time.
 */
export async function matches(
  message: Uint8Array<ArrayBuffer>,
  keys: Keys,
  candidates: readonly string[],
): Promise<boolean> {
  const signatures = wellFormed(candidates).map(hexToBytes);
=======
>>>>>>> origin/main
  if (!signatures.length) return false;
  const canonical = canonicalJsonWithin(body, 2 * size + CANONICAL_SLACK);
  return (
    canonical !== undefined &&
    matchesSignatures(encodeUtf8SurrogatePass(canonical), secrets, signatures)
  );
}

/** Exact UTF-16 length of `s` as canonical JSON (`quoteString`), without allocating a string. */
function quotedStringLength(s: string): number {
  let len = s.length + 2;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x20 && c !== 0x22 && c !== 0x5c) continue;
    len +=
      c === 0x22 || c === 0x5c || c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d
        ? 1
        : 5;
  }
  return len;
}

/** Estimate the escape-aware JSON length of `value` without allocating serialized strings. */
function estimateJsonLength(value: unknown): number {
  const seen = new Set<object>();
  const measure = (item: unknown, depth: number): number => {
    switch (typeof item) {
      case "string":
        return quotedStringLength(item);
      case "number":
        return String(item).length;
      case "bigint":
        return item.toString().length;
      case "boolean":
        return item ? 4 : 5;
      case "object": {
        if (item === null) return 4;
        if (depth >= MAX_DEPTH || seen.has(item)) return -1;
        seen.add(item);
        let total = 2;
        if (Array.isArray(item)) {
          for (const entry of item as unknown[]) {
            const sub = measure(entry, depth + 1);
            if (sub < 0) return -1;
            total += sub + 1;
          }
        } else {
          const record = item as Record<string, unknown>;
          for (const key in record) {
            if (Object.prototype.hasOwnProperty.call(record, key)) {
              const sub = measure(record[key], depth + 1);
              if (sub < 0) return -1;
              total += quotedStringLength(key) + 2 + sub;
            }
          }
        }
        seen.delete(item);
        return total;
      }
      default:
        return 0;
    }
  };
  const length = measure(value, 0);
  return length < 0 ? 0 : length;
}

/** Exact UTF-8 byte length of a valid UTF-16 string without allocating a Uint8Array. */
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Python's `str()` of a body field, as the backend formats it for
 * X-Signature-Simple: absent is "", null is "None", booleans "True" and
 * "False", integers in decimal, floats in `repr` form, strings as they are.
 * `undefined` means the field cannot be reproduced (an object or array, whose
 * Python repr is not rebuilt here), so no simple signature can match.
 */
function pyStr(value: JsonValue | undefined): string | undefined {
  if (value === undefined) return "";
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "string") return value;
  if (value instanceof LosslessNumber) {
    return value.isInteger ? integerLiteralString(value.raw) : pyFloatRepr(Number(value.raw));
  }
  return undefined;
}

/** What X-Signature-Simple signs: `{timestamp}:{session_id}:{status}:{webhook_type}`. */
function simpleMessage(body: JsonObject): Uint8Array<ArrayBuffer> | undefined {
  const parts: string[] = [];
  for (const key of ["timestamp", "session_id", "status", "webhook_type"]) {
    const part = pyStr(body[key]);
    if (part === undefined) return undefined;
    parts.push(part);
  }
  const message = parts.join(":");
  // The backend encodes this strictly, so it never signs a lone surrogate.
  return hasLoneSurrogate(message) ? undefined : encoder.encode(message);
}

<<<<<<< HEAD
/**
 * The exact bytes of a raw body, copied so the caller cannot change them while
 * they are verified. `usage` is the TypeError message for anything else.
 */
export function rawBodyBytes(rawBody: unknown, usage: string): Uint8Array<ArrayBuffer> {
=======
function readRawBody(rawBody: unknown): {
  bytes: Uint8Array<ArrayBuffer> | null;
  byteLength: number;
  text: string;
} {
>>>>>>> origin/main
  if (typeof rawBody === "string") {
    // Python's str.encode("utf-8") refuses a lone surrogate.
    if (hasLoneSurrogate(rawBody)) {
      throw new WebhookVerificationError(
        "invalid_payload",
        "The webhook body is not valid UTF-8 text.",
      );
    }
<<<<<<< HEAD
    return encoder.encode(rawBody);
=======
    return { bytes: null, byteLength: utf8ByteLength(rawBody), text: rawBody };
>>>>>>> origin/main
  }
  if (rawBody instanceof ArrayBuffer) return new Uint8Array(rawBody.slice(0));
  if (ArrayBuffer.isView(rawBody)) {
    const bytes = new Uint8Array(rawBody.byteLength);
    bytes.set(new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength));
    return bytes;
  }
<<<<<<< HEAD
  throw new TypeError(usage);
}

function bodyBytes(rawBody: unknown): { bytes: Uint8Array<ArrayBuffer>; text: string } {
  const bytes = rawBodyBytes(
    rawBody,
    "verifyWebhook needs the raw request body as a string, Uint8Array or ArrayBuffer; for a body your framework already parsed, use verifyWebhookParsed.",
  );
  return { bytes, text: typeof rawBody === "string" ? rawBody : decodeUtf8(bytes) };
=======
  return { bytes, byteLength: bytes.length, text: decodeUtf8(bytes) };
>>>>>>> origin/main
}

/**
 * Verify a webhook delivery and return its typed event.
 *
 * Pass the exact request body (a string, `Uint8Array` or `ArrayBuffer`), the
 * request headers and the destination's secret (an array of secrets during a
 * rotation). The delivery is accepted when `X-Signature` matches the body, or
 * `X-Signature-V2` matches its canonical JSON, or one of their `-Previous`
 * variants matches; signatures are compared in constant time. The body's
 * `timestamp` must be an integer, equal to `X-Timestamp` when that header is
 * present, and within `tolerance` seconds of now.
 *
 * The event is the parsed body (`JSON.parse`, so integers above 2^53 lose
 * precision in it; the signature is checked on the exact text) with two
 * non-enumerable properties, `verifiedBy` and `bodyAuthenticated`.
 *
 * Throws a `WebhookVerificationError` (see its `reason`) for anything the
 * request carries, and a `ConfigurationError` for a missing or empty secret or
 * an invalid tolerance.
 */
export async function verifyWebhook(
  rawBody: string | Uint8Array | ArrayBuffer,
  headers: WebhookHeaders,
  secret: WebhookSecret,
  options: VerifyWebhookOptions = {},
): Promise<WebhookEvent> {
  const secrets = normaliseSecrets(secret);
  const tolerance = checkTolerance(options.tolerance);
  const rawInput = readRawBody(rawBody);
  const { text } = rawInput;
  const body = parseJson(text);
  if (!isJsonObject(body)) {
    throw new WebhookVerificationError("invalid_payload", "The webhook body is not a JSON object.");
  }
  const extracted = extractHeaders(headers);
  const timestamp = body.timestamp;
  checkTimestamp(
    timestamp instanceof LosslessNumber && timestamp.isInteger
      ? { exact: BigInt(timestamp.raw), approx: Number(timestamp.raw) }
      : null,
    extracted.timestamp,
    tolerance,
  );

  const hasRaw = Boolean(extracted.sig || extracted.sigPrev);
  const hasV2 = Boolean(extracted.sigV2 || extracted.sigV2Prev);
  const hasSimple = Boolean(extracted.sigSimple || extracted.sigSimplePrev);
  if (!hasRaw && !hasV2 && !hasSimple) {
    throw new WebhookVerificationError(
      "missing_signature",
      "The delivery has no X-Signature header.",
    );
  }
  let verifiedBy: WebhookVerifiedBy | undefined;
  if (hasRaw) {
    const rawSigs = decodePair(extracted.sig, extracted.sigPrev);
    if (
      rawSigs.length &&
      (await matchesSignatures(rawInput.bytes ?? encoder.encode(text), secrets, rawSigs))
    ) {
      verifiedBy = "signature";
    }
  }
  if (!verifiedBy && hasV2) {
    const v2Sigs = decodePair(extracted.sigV2, extracted.sigV2Prev);
    if (v2Sigs.length && (await matchesCanonical(body, rawInput.byteLength, secrets, v2Sigs))) {
      verifiedBy = "signature_v2";
    }
  }
  if (!verifiedBy && options.allowSimple === true && hasSimple) {
    const simpleSigs = decodePair(extracted.sigSimple, extracted.sigSimplePrev);
    if (simpleSigs.length) {
      const message = simpleMessage(body);
      if (message && (await matchesSignatures(message, secrets, simpleSigs))) {
        verifiedBy = "signature_simple";
      }
    }
  }
  if (!verifiedBy) {
    throw new WebhookVerificationError(
      "invalid_signature",
      !hasRaw && !hasV2 && options.allowSimple !== true
        ? "Only X-Signature-Simple is present, and it counts only with allowSimple."
        : "No webhook signature matches the secret.",
    );
  }
  return parseEvent(JSON.parse(text) as Record<string, unknown>, verifiedBy);
}

/**
 * Verify a delivery when the framework only gives you the parsed JSON body.
 *
 * Only `X-Signature-V2` (and `X-Signature-V2-Previous`) can be checked, because
 * the other signatures cover the exact body bytes; prefer {@link verifyWebhook}
 * with the raw body whenever you can get it. Numbers from `JSON.parse` lose
 * precision above 2^53, so a body with such an integer fails with
 * `invalid_signature` here unless it was parsed into a bigint.
 *
 * Returns a copy of `payload` with the non-enumerable `verifiedBy` and
 * `bodyAuthenticated`; `payload` itself is not changed.
 */
export async function verifyWebhookParsed(
  payload: unknown,
  headers: WebhookHeaders,
  secret: WebhookSecret,
  options: VerifyWebhookParsedOptions = {},
): Promise<WebhookEvent> {
  const secrets = normaliseSecrets(secret);
  const tolerance = checkTolerance(options.tolerance);
  if (!isPlainObject(payload)) {
    throw new WebhookVerificationError(
      "invalid_payload",
      typeof payload === "string" || payload instanceof ArrayBuffer || ArrayBuffer.isView(payload)
        ? "verifyWebhookParsed needs the parsed JSON object; pass the raw body to verifyWebhook."
        : "The webhook payload is not a JSON object.",
    );
  }
  const body = { ...payload };
  const extracted = extractHeaders(headers);
  const timestamp = body.timestamp;
  checkTimestamp(
    (typeof timestamp === "number" && Number.isInteger(timestamp)) || typeof timestamp === "bigint"
      ? { exact: BigInt(timestamp), approx: Number(timestamp) }
      : null,
    extracted.timestamp,
    tolerance,
  );
  if (!extracted.sigV2 && !extracted.sigV2Prev) {
    throw new WebhookVerificationError(
      "missing_signature",
      "verifyWebhookParsed needs X-Signature-V2; pass the raw body to verifyWebhook to check X-Signature.",
    );
  }
  const v2Sigs = decodePair(extracted.sigV2, extracted.sigV2Prev);
  if (
    !v2Sigs.length ||
    !(await matchesCanonical(body, estimateJsonLength(body), secrets, v2Sigs))
  ) {
    throw new WebhookVerificationError(
      "invalid_signature",
      "No webhook signature matches the secret.",
    );
  }
  // A deep copy: parseEvent decodes the decision's date-times in place.
  return parseEvent(structuredClone(body), "signature_v2");
}
