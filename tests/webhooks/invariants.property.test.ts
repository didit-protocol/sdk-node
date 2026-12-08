// Formal cryptographic & protocol invariants for webhook verification
// (fast-check property-based tests + exhaustive boundary proofs).

import { webcrypto } from "node:crypto";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { constantTimeEqual } from "../../src/authentication/encoding.js";
import { ConfigurationError, WebhookVerificationError } from "../../src/core/errors.js";
import { canonicalJson, compareCodePoints } from "../../src/webhooks/canonical.js";
import { decodeUtf8, isJsonObject, parseJson } from "../../src/webhooks/json.js";
import { verifyWebhook, verifyWebhookParsed } from "../../src/webhooks/verify.js";
import { NOW, reasonOf, SECRET, sign } from "./helpers.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const encoder = new TextEncoder();

/** Safe Unicode strings without lone surrogates (valid UTF-8). */
const validUtf8String = fc
  .string({ unit: "binary-ascii", minLength: 0, maxLength: 32 })
  .chain((s) => fc.oneof(fc.constant(s), fc.string({ minLength: 0, maxLength: 24 })));

/** Non-empty secret valid for HMAC-SHA256 (no lone surrogates). */
const validSecret = fc
  .string({ minLength: 1, maxLength: 64 })
  .filter((s) => !/[\uD800-\uDFFF]/.test(s))
  .map((s) => `whsec_test_${s}`);

/** Safe JSON leaf values (finite numbers, strings without lone surrogates, booleans, null). */
const safeJsonValue: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: "small" },
    fc.constant(null),
    fc.boolean(),
    fc.integer({ min: -1_000_000_000, max: 1_000_000_000 }),
    fc.double({ noNaN: true, noDefaultInfinity: true, min: -1e12, max: 1e12 }),
    fc.string({ maxLength: 20 }).filter((s) => !/[\uD800-\uDFFF]/.test(s)),
    fc.array(tie("value"), { maxLength: 4 }),
    fc.dictionary(
      fc
        .string({ minLength: 1, maxLength: 12 })
        .filter((k) => k !== "__proto__" && !/[\uD800-\uDFFF]/.test(k)),
      tie("value"),
      { maxKeys: 4 },
    ),
  ),
})).value;

/** Arbitrary webhook payload object with a fresh integer timestamp. */
const webhookPayloadArb = fc
  .dictionary(
    fc
      .string({ minLength: 1, maxLength: 16 })
      .filter(
        (k) =>
          k !== "__proto__" &&
          k !== "timestamp" &&
          k !== "verifiedBy" &&
          k !== "bodyAuthenticated" &&
          !/[\uD800-\uDFFF]/.test(k),
      ),
    safeJsonValue,
    { maxKeys: 6 },
  )
  .map((extra) => ({
    ...extra,
    timestamp: NOW,
    webhook_type: typeof extra.webhook_type === "string" ? extra.webhook_type : "status.updated",
  }));

describe("webhook HMAC-SHA256 formal invariants", () => {
  it("INV-W1: exact round-trip validity for arbitrary UTF-8/binary payloads and secrets", async () => {
    await fc.assert(
      fc.asyncProperty(webhookPayloadArb, validSecret, async (data, secret) => {
        const canonical = canonicalJson(data);
        const bytes = encoder.encode(canonical);
        const rawSig = sign(secret, bytes);
        const v2Sig = sign(secret, canonical);
        const headers = {
          "X-Timestamp": String(NOW),
          "X-Signature": rawSig,
          "X-Signature-V2": v2Sig,
        };

        // String raw body -> X-Signature
        const fromStr = await verifyWebhook(canonical, headers, secret);
        expect(fromStr.verifiedBy).toBe("signature");
        expect(fromStr.bodyAuthenticated).toBe(true);
        expect(fromStr.timestamp).toBe(NOW);

        // Uint8Array raw body -> X-Signature
        const fromBytes = await verifyWebhook(bytes, headers, secret);
        expect(fromBytes.verifiedBy).toBe("signature");
        expect(fromBytes.bodyAuthenticated).toBe(true);

        // ArrayBuffer raw body -> X-Signature
        const fromBuf = await verifyWebhook(bytes.buffer, headers, secret);
        expect(fromBuf.verifiedBy).toBe("signature");

        // Re-encoded JSON (pretty-printed) -> X-Signature-V2
        const reencoded = JSON.stringify(JSON.parse(canonical), null, 2);
        const fromV2 = await verifyWebhook(
          reencoded,
          { "X-Timestamp": String(NOW), "X-Signature-V2": v2Sig },
          secret,
        );
        expect(fromV2.verifiedBy).toBe("signature_v2");
        expect(fromV2.bodyAuthenticated).toBe(true);

        // verifyWebhookParsed -> X-Signature-V2
        const fromParsed = await verifyWebhookParsed(
          JSON.parse(canonical),
          { "X-Timestamp": String(NOW), "X-Signature-V2": v2Sig },
          secret,
        );
        expect(fromParsed.verifiedBy).toBe("signature_v2");
        expect(fromParsed.bodyAuthenticated).toBe(true);
      }),
      { numRuns: 60 },
    );
  });

  it("INV-W2: 100% rejection of any single-bit payload tamper", async () => {
    const REJECT_REASONS = [
      "invalid_payload",
      "missing_timestamp",
      "timestamp_mismatch",
      "timestamp_out_of_tolerance",
      "invalid_signature",
    ];
    await fc.assert(
      fc.asyncProperty(
        webhookPayloadArb,
        validSecret,
        fc.nat(),
        fc.integer({ min: 0, max: 7 }),
        async (data, secret, rawIdx, bit) => {
          const canonical = canonicalJson(data);
          const bytes = encoder.encode(canonical);
          const idx = rawIdx % bytes.length;
          const tampered = new Uint8Array(bytes);
          tampered[idx] = (tampered[idx] ?? 0) ^ (1 << bit);

          const rawSig = sign(secret, bytes);
          const v2Sig = sign(secret, canonical);

          // X-Signature signs the exact wire bytes: EVERY single-bit flip must reject.
          const rawReason = await reasonOf(
            verifyWebhook(
              tampered,
              { "X-Timestamp": String(NOW), "X-Signature": rawSig },
              secret,
            ),
          );
          expect(REJECT_REASONS).toContain(rawReason);

          // X-Signature-V2 signs canonical JSON: must reject every flip unless the flipped
          // bytes happen to be an alternate JSON spelling of the exact same canonical payload
          // (e.g. `5e-324` -> `5E-324` / `4e-324`, or `\u001a` -> `\u001A`), in which case
          // X-Signature must still have failed and only X-Signature-V2 may authenticate it.
          let sameCanonical = false;
          try {
            const parsed = parseJson(decodeUtf8(tampered));
            sameCanonical = isJsonObject(parsed) && canonicalJson(parsed) === canonical;
          } catch {
            // Invalid UTF-8 or JSON cannot share canonical form.
          }

          const bothHeaders = {
            "X-Timestamp": String(NOW),
            "X-Signature": rawSig,
            "X-Signature-V2": v2Sig,
          };
          if (sameCanonical) {
            const event = await verifyWebhook(tampered, bothHeaders, secret);
            expect(event.verifiedBy).toBe("signature_v2");
            expect(event.bodyAuthenticated).toBe(true);
          } else {
            const v2Reason = await reasonOf(verifyWebhook(tampered, bothHeaders, secret));
            expect(REJECT_REASONS).toContain(v2Reason);
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  it("INV-W2b: canonical-preserving bit flips (e.g. 5e-324 -> 5E-324, \\u001a -> \\u001A) fail X-Signature and pass only X-Signature-V2", async () => {
    const cases: [Record<string, unknown>, string, string][] = [
      [
        { n: 5e-324, timestamp: NOW, webhook_type: "status.updated" },
        "5e-324",
        "5E-324", // single-bit flip (bit 5: 'e' -> 'E')
      ],
      [
        { n: 5e-324, timestamp: NOW, webhook_type: "status.updated" },
        "5e-324",
        "4e-324", // single-bit flip (bit 0: '5' -> '4', same IEEE-754 subnormal)
      ],
      [
        { s: "\u001a", timestamp: NOW, webhook_type: "status.updated" },
        "\\u001a",
        "\\u001A", // single-bit flip (bit 5: 'a' -> 'A')
      ],
    ];
    for (const [data, from, to] of cases) {
      const canonical = canonicalJson(data);
      expect(canonical).toContain(from);
      const flipped = canonical.replace(from, to);
      expect(flipped).not.toBe(canonical);

      const rawSig = sign(SECRET, canonical);
      const v2Sig = sign(SECRET, canonical);

      expect(
        await reasonOf(
          verifyWebhook(flipped, { "X-Timestamp": String(NOW), "X-Signature": rawSig }, SECRET),
        ),
      ).toBe("invalid_signature");

      const event = await verifyWebhook(
        flipped,
        { "X-Timestamp": String(NOW), "X-Signature": rawSig, "X-Signature-V2": v2Sig },
        SECRET,
      );
      expect(event.verifiedBy).toBe("signature_v2");
      expect(event.bodyAuthenticated).toBe(true);
    }

    // Whereas a bit flip that changes the canonical value (5e-324 -> 5e-325 -> 0) rejects both.
    const canonical = canonicalJson({ n: 5e-324, timestamp: NOW, webhook_type: "status.updated" });
    const semanticFlip = canonical.replace("5e-324", "5e-325");
    expect(
      await reasonOf(
        verifyWebhook(
          semanticFlip,
          {
            "X-Timestamp": String(NOW),
            "X-Signature": sign(SECRET, canonical),
            "X-Signature-V2": sign(SECRET, canonical),
          },
          SECRET,
        ),
      ),
    ).toBe("invalid_signature");
  });

  it("INV-W3: 100% rejection of any single-bit signature tamper & non-canonical hex", async () => {
    const HEX = "0123456789abcdef";
    await fc.assert(
      fc.asyncProperty(
        webhookPayloadArb,
        validSecret,
        fc.integer({ min: 0, max: 63 }),
        fc.integer({ min: 1, max: 15 }),
        async (data, secret, pos, delta) => {
          const canonical = canonicalJson(data);
          const sig = sign(secret, canonical);
          const origNibble = HEX.indexOf(sig[pos]!);
          const flippedChar = HEX[(origNibble ^ delta) & 0xf]!;
          const tamperedSig = sig.slice(0, pos) + flippedChar + sig.slice(pos + 1);

          // Single-nibble tamper on X-Signature
          expect(
            await reasonOf(
              verifyWebhook(
                canonical,
                { "X-Timestamp": String(NOW), "X-Signature": tamperedSig },
                secret,
              ),
            ),
          ).toBe("invalid_signature");

          // Single-nibble tamper on X-Signature-V2
          expect(
            await reasonOf(
              verifyWebhook(
                canonical,
                { "X-Timestamp": String(NOW), "X-Signature-V2": tamperedSig },
                secret,
              ),
            ),
          ).toBe("invalid_signature");

          // Uppercase hex must always be rejected without invoking crypto.subtle.verify
          if (/[a-f]/.test(sig)) {
            const spy = vi.spyOn(webcrypto.subtle, "verify");
            expect(
              await reasonOf(
                verifyWebhook(
                  canonical,
                  { "X-Timestamp": String(NOW), "X-Signature": sig.toUpperCase() },
                  secret,
                ),
              ),
            ).toBe("invalid_signature");
            expect(spy).not.toHaveBeenCalled();
            spy.mockRestore();
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("INV-W4: 100% rejection of any secret tamper & soundness of multi-secret rotation", async () => {
    await fc.assert(
      fc.asyncProperty(
        webhookPayloadArb,
        validSecret,
        validSecret,
        fc.integer({ min: 0, max: 2 }),
        async (data, secret, otherSecret, insertAt) => {
          fc.pre(secret !== otherSecret);
          const canonical = canonicalJson(data);
          const headers = {
            "X-Timestamp": String(NOW),
            "X-Signature": sign(secret, canonical),
            "X-Signature-V2": sign(secret, canonical),
          };

          // Single-character mutation of the secret rejects
          const mutated = secret.slice(0, -1) + (secret.endsWith("x") ? "y" : "x");
          expect(await reasonOf(verifyWebhook(canonical, headers, mutated))).toBe(
            "invalid_signature",
          );
          expect(await reasonOf(verifyWebhook(canonical, headers, otherSecret))).toBe(
            "invalid_signature",
          );

          // Rotation list containing the true secret accepts at any position
          const rotation = [otherSecret, mutated];
          rotation.splice(insertAt, 0, secret);
          const event = await verifyWebhook(canonical, headers, rotation);
          expect(event.verifiedBy).toBe("signature");
          expect(event.bodyAuthenticated).toBe(true);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("INV-W5: constant-time equality helper agrees with === on all arbitrary UTF-8 strings", () => {
    fc.assert(
      fc.property(validUtf8String, validUtf8String, (a, b) => {
        expect(constantTimeEqual(a, b)).toBe(a === b);
        expect(constantTimeEqual(a, a)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it("INV-W6: exact timestamp replay-window boundary (|now - ts| == tolerance vs tolerance + 1)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1_000_000_000, max: 2_000_000_000 }),
        fc.integer({ min: 0, max: 86_400 }),
        async (nowSec, tolerance) => {
          vi.setSystemTime(nowSec * 1000);

          const checkAt = async (ts: number) => {
            const body = JSON.stringify({ timestamp: ts, webhook_type: "status.updated" });
            const headers = {
              "X-Timestamp": String(ts),
              "X-Signature": sign(SECRET, body),
            };
            return verifyWebhook(body, headers, SECRET, { tolerance });
          };

          // Exact boundaries (past, exact, future) MUST accept
          expect((await checkAt(nowSec - tolerance)).timestamp).toBe(nowSec - tolerance);
          expect((await checkAt(nowSec)).timestamp).toBe(nowSec);
          expect((await checkAt(nowSec + tolerance)).timestamp).toBe(nowSec + tolerance);

          // 1 second beyond boundary in either direction MUST reject with timestamp_out_of_tolerance
          expect(await reasonOf(checkAt(nowSec - tolerance - 1))).toBe(
            "timestamp_out_of_tolerance",
          );
          expect(await reasonOf(checkAt(nowSec + tolerance + 1))).toBe(
            "timestamp_out_of_tolerance",
          );
        },
      ),
      { numRuns: 60 },
    );
  });

  it("INV-W6b: negative or NaN tolerance always throws ConfigurationError; malformed X-Timestamp always rejects", async () => {
    const body = JSON.stringify({ timestamp: NOW, webhook_type: "status.updated" });
    const validHeaders = { "X-Signature": sign(SECRET, body), "X-Timestamp": String(NOW) };

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.double({ max: -1e-9, noNaN: true }), fc.constant(Number.NaN)),
        async (badTol) => {
          await expect(
            verifyWebhook(body, validHeaders, SECRET, { tolerance: badTol }),
          ).rejects.toBeInstanceOf(ConfigurationError);
        },
      ),
      { numRuns: 40 },
    );

    const pySpaces = new Set([
      0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000,
      0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028,
      0x2029, 0x202f, 0x205f, 0x3000,
    ]);
    await fc.assert(
      fc.asyncProperty(
        fc.string({ maxLength: 30 }).filter((s) => {
          let start = 0;
          let end = s.length;
          while (start < end && pySpaces.has(s.charCodeAt(start))) start++;
          while (end > start && pySpaces.has(s.charCodeAt(end - 1))) end--;
          const stripped = s.slice(start, end);
          return !/^[0-9]{1,20}$/.test(stripped) || BigInt(stripped) !== BigInt(NOW);
        }),
        async (badHeader) => {
          const reason = await reasonOf(
            verifyWebhook(
              body,
              { "X-Signature": sign(SECRET, body), "X-Timestamp": badHeader },
              SECRET,
            ),
          );
          expect(reason).toBe("timestamp_mismatch");
        },
      ),
      { numRuns: 60 },
    );
  });

  it("INV-W7: canonicalJson key-order invariance, idempotency, and Unicode code-point total order", () => {
    // Key-order permutation invariance & idempotency
    fc.assert(
      fc.property(webhookPayloadArb, fc.nat(), (data, seed) => {
        const keys = Object.keys(data);
        const permuted: Record<string, unknown> = {};
        const rotated = keys
          .slice(seed % Math.max(1, keys.length))
          .concat(keys.slice(0, seed % Math.max(1, keys.length)));
        for (const k of rotated) permuted[k] = (data as Record<string, unknown>)[k];

        const c1 = canonicalJson(data);
        const c2 = canonicalJson(permuted);
        expect(c1).toBe(c2);
        expect(canonicalJson(JSON.parse(c1))).toBe(c1);
      }),
      { numRuns: 150 },
    );

    // compareCodePoints strict weak ordering (including surrogates & astral code points)
    const trickyString = fc.oneof(
      fc.string({ maxLength: 8 }),
      fc.constantFrom("\uD83D\uDE00", "\uD83D\uFFFF", "\uD83D\u0041", "\uFB00", "\uE000", ""),
    );
    fc.assert(
      fc.property(trickyString, trickyString, trickyString, (a, b, c) => {
        expect(compareCodePoints(a, a)).toBe(0);
        expect(Math.sign(compareCodePoints(a, b)) + Math.sign(compareCodePoints(b, a))).toBe(0);
        if (compareCodePoints(a, b) <= 0 && compareCodePoints(b, c) <= 0) {
          expect(compareCodePoints(a, c)).toBeLessThanOrEqual(0);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("INV-W8: unknown webhook types and arbitrary extra fields never crash and never spoof auth flags", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 32 }).filter((s) => !/[\uD800-\uDFFF]/.test(s)),
        fc.dictionary(
          fc
            .string({ minLength: 1, maxLength: 16 })
            .filter(
              (k) =>
                k !== "__proto__" &&
                k !== "timestamp" &&
                k !== "webhook_type" &&
                !/[\uD800-\uDFFF]/.test(k),
            ),
          safeJsonValue,
          { maxKeys: 5 },
        ),
        async (unknownType, extra) => {
          const data: Record<string, unknown> = {
            ...extra,
            timestamp: NOW,
            webhook_type: unknownType,
            // Attempt to spoof internal metadata flags in the payload:
            verifiedBy: "spoofed",
            bodyAuthenticated: false,
          };
          const canonical = canonicalJson(data);
          const headers = {
            "X-Timestamp": String(NOW),
            "X-Signature-V2": sign(SECRET, canonical),
          };
          const event = await verifyWebhook(canonical, headers, SECRET);
          expect(event.webhook_type).toBe(unknownType);
          expect(event.verifiedBy).toBe("signature_v2");
          expect(event.bodyAuthenticated).toBe(true);
          expect(Object.keys(event)).not.toContain("verifiedBy");
          expect(Object.keys(event)).not.toContain("bodyAuthenticated");
        },
      ),
      { numRuns: 50 },
    );
  });

  it("INV-W9: arbitrary malformed/truncated bytes always raise WebhookVerificationError (never unhandled crash)", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 256 }), async (randomBytes) => {
        const headers = {
          "X-Timestamp": String(NOW),
          "X-Signature": sign(SECRET, randomBytes),
        };
        const err = await verifyWebhook(randomBytes, headers, SECRET).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(WebhookVerificationError);
      }),
      { numRuns: 100 },
    );
  });
});
