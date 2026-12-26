// Formal protocol invariants for retries, idempotency, error handling, secret redaction,
// and forward-compatible deserialization (fast-check property-based tests + exhaustive proofs).

import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseRetryAfter, retryDelay, shouldRetryStatus } from "../../src/core/api-client.js";
import { decodeDates } from "../../src/core/dates.js";
import {
  APIResponseValidationError,
  APIStatusError,
  AuthenticationError,
  BadRequestError,
  ConfigurationError,
  ConflictError,
  DiditError,
  InternalServerError,
  makeStatusError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitError,
  UnprocessableEntityError,
} from "../../src/core/errors.js";
import Didit from "../../src/index.js";
import { DATE_PLANS } from "../../src/resources/date-plans.js";
import { fakeFetch } from "../helpers/mock-api.js";

afterEach(() => {
  vi.restoreAllMocks();
});

/** Valid HTTP header token secrets (printable ASCII 0x21..0x7e, length 12..40, safe for redaction checks). */
const apiKeyArb = fc
  .string({
    unit: fc.integer({ min: 0x21, max: 0x7e }).map((c) => String.fromCharCode(c)),
    minLength: 12,
    maxLength: 32,
  })
  .filter((s) => !s.includes("[redacted]"))
  .map((s) => `sk_prop_${s}`);

/** Safe JSON value for arbitrary unknown response fields. */
const unknownJsonArb: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    fc.constant(null),
    fc.boolean(),
    fc.integer({ min: -1_000_000, max: 1_000_000 }),
    fc.double({ noNaN: true, noDefaultInfinity: true, min: -1e9, max: 1e9 }),
    fc.string({ maxLength: 32 }),
    fc.array(tie("value"), { maxLength: 4 }),
    fc.dictionary(
      fc.string({ minLength: 1, maxLength: 16 }).filter((k) => k !== "__proto__"),
      tie("value"),
      { maxKeys: 5 },
    ),
  ),
})).value;

describe("retry & idempotency formal invariants", () => {
  it("INV-R1: exponential backoff ceiling is monotonically non-decreasing and bounded in [0, 8000]", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000 }),
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        (attempt, rand) => {
          const delay = retryDelay(attempt, () => rand);
          const expectedCeiling = Math.min(8_000, 500 * 2 ** attempt);
          expect(Number.isFinite(delay)).toBe(true);
          expect(delay).toBeGreaterThanOrEqual(0);
          expect(delay).toBeLessThanOrEqual(expectedCeiling);
          expect(delay).toBeLessThanOrEqual(8_000);

          // Ceiling monotonicity: maxDelay(n) <= maxDelay(n + 1)
          const c0 = retryDelay(attempt, () => 1);
          const c1 = retryDelay(attempt + 1, () => 1);
          expect(c0).toBeLessThanOrEqual(c1);
          expect(c1).toBeLessThanOrEqual(8_000);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("INV-R2: parseRetryAfter always returns undefined or a bounded finite delay in [0, 60000]", () => {
    const fixedNow = Date.parse("2026-10-17T10:00:00Z");

    // Arbitrary numeric Retry-After strings
    fc.assert(
      fc.property(
        fc.double({ min: -1e9, max: 1e9, noNaN: true, noDefaultInfinity: true }),
        (seconds) => {
          const parsed = parseRetryAfter(seconds.toFixed(3), fixedNow);
          expect(parsed).toBeDefined();
          expect(Number.isFinite(parsed)).toBe(true);
          expect(parsed).toBeGreaterThanOrEqual(0);
          expect(parsed).toBeLessThanOrEqual(60_000);
        },
      ),
      { numRuns: 200 },
    );

    // Arbitrary HTTP-date Retry-After headers
    fc.assert(
      fc.property(fc.integer({ min: -3_600_000, max: 3_600_000 }), (deltaMs) => {
        const header = new Date(fixedNow + deltaMs).toUTCString();
        const parsed = parseRetryAfter(header, fixedNow);
        expect(parsed).toBeDefined();
        expect(parsed).toBeGreaterThanOrEqual(0);
        expect(parsed).toBeLessThanOrEqual(60_000);
      }),
      { numRuns: 200 },
    );

    // Arbitrary strings never throw and always return undefined or [0, 60000]
    fc.assert(
      fc.property(fc.string({ maxLength: 64 }), (raw) => {
        const parsed = parseRetryAfter(raw, fixedNow);
        if (parsed !== undefined) {
          expect(Number.isFinite(parsed)).toBe(true);
          expect(parsed).toBeGreaterThanOrEqual(0);
          expect(parsed).toBeLessThanOrEqual(60_000);
        }
      }),
      { numRuns: 200 },
    );
  });

  it("INV-R3: exhaustive HTTP method x status retry matrix (never retries non-idempotent 4xx/5xx except 429)", () => {
    const IDEMPOTENT_METHODS = ["GET", "HEAD", "PUT", "DELETE", "OPTIONS"] as const;
    const NON_IDEMPOTENT_METHODS = ["POST", "PATCH"] as const;

    for (let status = 400; status <= 599; status++) {
      for (const method of IDEMPOTENT_METHODS) {
        const expected = status === 408 || status === 429 || status >= 500;
        expect(shouldRetryStatus(method, status, false), `${method} ${status}`).toBe(expected);
        expect(shouldRetryStatus(method, status, true), `${method} ${status} keyed`).toBe(expected);
      }
      for (const method of NON_IDEMPOTENT_METHODS) {
        // Without Idempotency-Key: ONLY 429 is ever retried
        expect(shouldRetryStatus(method, status, false), `${method} ${status} unkeyed`).toBe(
          status === 429,
        );
        // With Idempotency-Key: follows idempotent rule (408, 429, 5xx)
        const expectedKeyed = status === 408 || status === 429 || status >= 500;
        expect(shouldRetryStatus(method, status, true), `${method} ${status} keyed`).toBe(
          expectedKeyed,
        );
      }
    }
  });

  it("INV-R3b: end-to-end bounded attempt count across arbitrary maxRetries and error statuses", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 400, max: 599 }),
        fc.boolean(),
        async (maxRetries, status, isPost) => {
          const { fetch, calls } = fakeFetch(() => ({ status, json: { detail: "fail" } }));
          const didit = new Didit({ apiKey: "sk_test_retry_key", maxRetries, fetch });

          const promise = isPost
            ? didit.sessions.create({ workflow_id: "wf" })
            : didit.users.retrieve("u");
          await expect(promise).rejects.toBeInstanceOf(APIStatusError);

          const expectedRetries = shouldRetryStatus(isPost ? "POST" : "GET", status, false)
            ? maxRetries
            : 0;
          expect(calls.length).toBe(expectedRetries + 1);
          expect(calls.length).toBeLessThanOrEqual(maxRetries + 1);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("INV-R4: Idempotency-Key accepts every valid 1..255 printable ASCII key and rejects all invalid keys before sending", async () => {
    const validKeyArb = fc
      .string({
        unit: fc.integer({ min: 0x20, max: 0x7e }).map((c) => String.fromCharCode(c)),
        minLength: 1,
        maxLength: 255,
      })
      .filter((s) => !s.startsWith(" ") && !s.endsWith(" "));

    await fc.assert(
      fc.asyncProperty(validKeyArb, async (key) => {
        const { fetch, calls } = fakeFetch(() => ({ status: 201, json: { session_id: "s" } }));
        const didit = new Didit({ apiKey: "sk_test_idem_key", maxRetries: 0, fetch });
        await didit.sessions.create({ workflow_id: "wf" }, { idempotencyKey: key });
        expect(calls).toHaveLength(1);
        expect(calls[0]!.headers.get("idempotency-key")).toBe(key);

        // Never sent on GET
        await didit.users.retrieve("u", { idempotencyKey: key });
        expect(calls[1]!.headers.get("idempotency-key")).toBeNull();
      }),
      { numRuns: 40 },
    );

    // Invalid keys: empty, leading/trailing space, >255 chars, control chars, non-ASCII
    const invalidKeyArb = fc.oneof(
      fc.constant(""),
      fc.constant(" "),
      fc.string({ minLength: 1, maxLength: 20 }).map((s) => ` ${s}`),
      fc.string({ minLength: 1, maxLength: 20 }).map((s) => `${s} `),
      fc.string({ minLength: 256, maxLength: 270 }).map((s) => s.replace(/[^a-z]/g, "a")),
      fc.constantFrom("key\nwith\nnewline", "key\twith\ttab", "key\u00e9nonascii", "key\x7fdel"),
    );

    await fc.assert(
      fc.asyncProperty(invalidKeyArb, async (badKey) => {
        const { fetch, calls } = fakeFetch(() => ({ status: 201, json: {} }));
        const didit = new Didit({ apiKey: "sk_test_idem_key", maxRetries: 0, fetch });
        await expect(
          didit.sessions.create({ workflow_id: "wf" }, { idempotencyKey: badKey }),
        ).rejects.toBeInstanceOf(ConfigurationError);
        expect(calls).toHaveLength(0);
      }),
      { numRuns: 40 },
    );
  });

  it("INV-R5: 409 idempotency_key_in_progress retries only when keyed; all other 409s throw ConflictError immediately", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 3 }),
        fc.oneof(
          fc.constant("idempotency_key_in_progress"),
          fc.constant("idempotency_key_reused"),
          fc
            .string({ minLength: 0, maxLength: 24 })
            .filter((s) => s !== "idempotency_key_in_progress"),
        ),
        fc.boolean(),
        async (maxRetries, code, withKey) => {
          const { fetch, calls } = fakeFetch(() => ({ status: 409, json: { code } }));
          const didit = new Didit({ apiKey: "sk_test_409_key", maxRetries, fetch });
          await expect(
            didit.sessions.create(
              { workflow_id: "wf" },
              withKey ? { idempotencyKey: "idem-409-key" } : {},
            ),
          ).rejects.toBeInstanceOf(ConflictError);

          const shouldRetry = withKey && code === "idempotency_key_in_progress";
          expect(calls.length).toBe(shouldRetry ? maxRetries + 1 : 1);
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("error & deserialization formal invariants", () => {
  it("INV-E1: malformed/truncated/JSON error bodies always produce typed APIStatusError and never leak API keys", async () => {
    const expectedClass = (status: number) => {
      switch (status) {
        case 400:
          return BadRequestError;
        case 401:
          return AuthenticationError;
        case 403:
          return PermissionDeniedError;
        case 404:
          return NotFoundError;
        case 409:
          return ConflictError;
        case 422:
          return UnprocessableEntityError;
        case 429:
          return RateLimitError;
        default:
          return status >= 500 ? InternalServerError : APIStatusError;
      }
    };

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 400, max: 599 }),
        apiKeyArb,
        fc.oneof(
          // Raw text / truncated JSON / JSON / URL-encoded / empty echoing raw, JSON-escaped,
          // percent-encoded, and form-encoded secrets
          fc.constant("raw"),
          fc.constant("truncated_json_raw"),
          fc.constant("truncated_json_escaped"),
          fc.constant("json_detail"),
          fc.constant("json_nested_key"),
          fc.constant("url_encoded"),
          fc.constant("empty"),
        ),
        async (status, apiKey, mode) => {
          let body: string;
          if (mode === "raw") body = `Error for key ${apiKey} in upstream gateway`;
          else if (mode === "truncated_json_raw") {
            // Trailing `{` guarantees invalid JSON even when `apiKey` contains `"}`.
            body = `{"detail":"bad ${apiKey} {`;
          } else if (mode === "truncated_json_escaped") {
            // Slicing off the closing `}` guarantees invalid JSON with a JSON-escaped secret.
            body = JSON.stringify({ detail: `bad ${apiKey}` }).slice(0, -1);
          } else if (mode === "json_detail") {
            body = JSON.stringify({ detail: `Rejected ${apiKey}`, request_id: `req_${apiKey}` });
          } else if (mode === "json_nested_key") {
            body = JSON.stringify({ [apiKey]: [`nested ${apiKey}`], extra: { k: apiKey } });
          } else if (mode === "url_encoded") {
            body = `error=${encodeURIComponent(apiKey)}&form=${new URLSearchParams({ s: apiKey }).toString()}`;
          } else {
            body = "";
          }

          const { fetch } = fakeFetch(() => ({
            status,
            body,
            contentType: mode.startsWith("json_") ? "application/json" : "text/plain",
            headers: {
              "x-echo-key": `Bearer ${apiKey}`,
              "x-request-id": `rid-${apiKey}`,
            },
          }));
          const didit = new Didit({ apiKey, maxRetries: 0, fetch });
          const err = await didit.users.retrieve("u").catch((e: unknown) => e);

          expect(err).toBeInstanceOf(DiditError);
          expect(err).toBeInstanceOf(APIStatusError);
          expect(err).toBeInstanceOf(expectedClass(status));

          const statusErr = err as APIStatusError;
          expect(statusErr.status).toBe(status);
          expect(statusErr.message).not.toContain(apiKey);
          expect(statusErr.headers.get("x-echo-key")).not.toContain(apiKey);
          expect(statusErr.headers.get("x-request-id")).not.toContain(apiKey);
          if (statusErr.body !== null) {
            expect(JSON.stringify(statusErr.body)).not.toContain(apiKey);
          }
          // Also check percent-encoded spelling does not survive when distinct
          const encoded = encodeURIComponent(apiKey);
          expect(statusErr.message).not.toContain(encoded);
          if (statusErr.body !== null) {
            expect(JSON.stringify(statusErr.body)).not.toContain(encoded);
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  it("INV-E1b: makeStatusError handles arbitrary status codes, __proto__ keys, and nested bodies without prototype mutation", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 300, max: 599 }),
        unknownJsonArb,
        apiKeyArb,
        (status, body, secret) => {
          const err = makeStatusError(status, body, new Headers({ "x-test": secret }), [secret]);
          expect(err).toBeInstanceOf(APIStatusError);
          expect(err.status).toBe(status);
          expect(err.headers.get("x-test")).not.toContain(secret);
          expect(err.message).not.toContain(secret);
        },
      ),
      { numRuns: 150 },
    );

    // Concrete adversarial check: server error body containing JSON "__proto__" key
    const protoPayload = JSON.parse(
      '{"__proto__":{"polluted":"sk_test_secret_999"},"detail":"err"}',
    );
    const err = makeStatusError(400, protoPayload, new Headers(), ["sk_test_secret_999"]);
    expect(Object.getPrototypeOf(err.body)).toBe(Object.prototype);
    expect((err.body as Record<string, unknown>).polluted).toBeUndefined();
    expect(JSON.stringify(err.body)).not.toContain("sk_test_secret_999");
  });

  it("INV-E2: malformed/truncated 2xx bodies always produce APIResponseValidationError without leaking secrets", async () => {
    const nonJsonArb = fc.string({ minLength: 1, maxLength: 120 }).filter((s) => {
      if (s.trim() === "") return false;
      try {
        JSON.parse(s);
        return false;
      } catch {
        return true;
      }
    });

    await fc.assert(
      fc.asyncProperty(nonJsonArb, apiKeyArb, async (badBody, apiKey) => {
        const { fetch } = fakeFetch(() => ({
          status: 200,
          // Trailing `{` guarantees invalid JSON even when `badBody` is `"` and `apiKey` ends with `"`.
          body: `${badBody} ${apiKey} {`,
          contentType: "text/html",
        }));
        const didit = new Didit({ apiKey, maxRetries: 0, fetch });
        const err = await didit.users.retrieve("u").catch((e: unknown) => e);
        expect(err).toBeInstanceOf(APIResponseValidationError);
        expect(err).toBeInstanceOf(DiditError);
        expect((err as APIResponseValidationError).status).toBe(200);
        expect((err as Error).message).not.toContain(apiKey);
      }),
      { numRuns: 50 },
    );
  });

  it("INV-E3: arbitrary unknown JSON fields never crash response deserialization or date decoding", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(
          fc.string({ minLength: 1, maxLength: 20 }).filter((k) => k !== "__proto__"),
          unknownJsonArb,
          { maxKeys: 10 },
        ),
        async (extraFields) => {
          const responsePayload: Record<string, unknown> = {
            ...extraFields,
            session_id: "11111111-2222-3333-4444-555555555555",
            created_at: "2026-10-17T10:00:00Z",
            status: "Approved",
          };
          const { fetch } = fakeFetch(() => ({ status: 200, json: responsePayload }));
          const didit = new Didit({ apiKey: "sk_test_deser_key", maxRetries: 0, fetch });

          const decision = await didit.sessions.retrieveDecision(
            "11111111-2222-3333-4444-555555555555",
          );
          expect(decision.session_id).toBe("11111111-2222-3333-4444-555555555555");
          expect(decision.created_at).toBeInstanceOf(Date);
          // Every unknown top-level field survives verbatim
          for (const key of Object.keys(extraFields)) {
            if (key === "session_id" || key === "created_at" || key === "status") continue;
            expect(Object.prototype.hasOwnProperty.call(decision, key)).toBe(true);
          }

          // Direct decodeDates on arbitrary payloads never throws
          expect(() =>
            decodeDates(JSON.parse(JSON.stringify(extraFields)), "SessionDecision", DATE_PLANS),
          ).not.toThrow();
        },
      ),
      { numRuns: 60 },
    );
  });
});
