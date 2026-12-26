// The HTTP transport shared by every resource (docs/DESIGN.md sections 6 to 8):
// configuration, headers, credentials, retries, timeouts, errors, pagination,
// multipart bodies and binary responses.

import { APIPromise, type RawResponse } from "./api-promise.js";
import { decodeDates, type DatePlan } from "./dates.js";
import {
  APIConnectionError,
  APIResponseValidationError,
  APITimeoutError,
  ConfigurationError,
  DiditError,
  makeStatusError,
  requestIdOf,
} from "./errors.js";
import { envLogLevel, formatLogLine, type Logger, type LogLevel } from "./logger.js";
import type { OperationSpec } from "./operation.js";
import { makePage, PagePromise, type Page } from "./pagination.js";
import type { RequestOptions } from "./request-options.js";
import { clientHeader, readEnv, userAgent } from "./runtime.js";
import { isUploadable, prepareFile, type Uploadable } from "./uploads.js";

export const DEFAULT_BASE_URL = "https://verification.didit.me";
export const DEFAULT_ACCOUNT_BASE_URL = "https://apx.didit.me/auth/v2";
/** Milliseconds. */
export const DEFAULT_TIMEOUT = 60_000;
export const DEFAULT_MAX_RETRIES = 2;
const INITIAL_RETRY_DELAY = 500;
const MAX_RETRY_DELAY = 8_000;
const MAX_RETRY_AFTER = 60_000;
const MAX_REDIRECTS = 5;

/** A `fetch` implementation. */
export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Options of the {@link Didit} client (docs/DESIGN.md section 6). */
export interface ClientOptions {
  /** The application's API key (header `x-api-key`). Default: `DIDIT_API_KEY`. */
  apiKey?: string | undefined;
  /** Default: `https://verification.didit.me`. */
  baseURL?: string | undefined;
  /** Needed by application-scoped methods (cases, networks, regulatory reports). Default: `DIDIT_ORGANIZATION_ID`. */
  organizationId?: string | undefined;
  /** Needed by application-scoped methods. Default: `DIDIT_APPLICATION_ID`. */
  applicationId?: string | undefined;
  /** Base URL of the account management API. Default: `https://apx.didit.me/auth/v2`. */
  accountBaseURL?: string | undefined;
  /** The `access_token` from `didit.account.login(...)`, for the account methods that need it. */
  accountToken?: string | undefined;
  /** Milliseconds per attempt. Default: 60 000. */
  timeout?: number | undefined;
  /** Retries of failed requests that are safe to retry. Default: 2. */
  maxRetries?: number | undefined;
  /** Headers to add to every request (not the credentials: use `apiKey` and `accountToken`). */
  defaultHeaders?: Record<string, string> | undefined;
  /** Your own `fetch` (proxies, instrumentation, mocks). Default: the global `fetch`. */
  fetch?: Fetch | undefined;
  /** Extra `fetch` options for every request (for example a proxy `dispatcher` on Node.js); a `signal` here cancels every request. */
  fetchOptions?: RequestInit | undefined;
  /** `debug` logs one line per request. Default: `DIDIT_LOG`, else `off`. */
  logLevel?: LogLevel | undefined;
  /** Where debug lines go. Default: `console`. */
  logger?: Logger | undefined;
}

interface PreparedRequest {
  method: string;
  url: string;
  /** The origin credentials may be sent to. */
  origin: string;
  headers: Headers;
  body: string | FormData | undefined;
  timeout: number;
  maxRetries: number;
  /** Whether the request carries an `Idempotency-Key`, which makes `POST` and `PATCH` safe to repeat. */
  keyed: boolean;
  /** The `signal` option and any `fetchOptions.signal`: the first to abort cancels the request. */
  signals: readonly AbortSignal[];
  fetchOptions: RequestInit | undefined;
}

const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);
// The Idempotency-Key header is sent on these methods only.
const KEY_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** 1 to 255 printable ASCII characters (space to "~"), the first and last not a space. */
const IDEMPOTENCY_KEY_PATTERN = /^(?:[!-~]|[!-~][ -~]{0,253}[!-~])$/;

// Errors raised before any byte of the request left this process (undici, Bun).
const NOT_SENT = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
  "ConnectionRefused",
  "FailedToOpenSocket",
]);

function errorCodes(error: unknown, depth = 0): string[] {
  if (typeof error !== "object" || error === null || depth > 4) return [];
  const out: string[] = [];
  const { code, cause, errors } = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof code === "string") out.push(code);
  out.push(...errorCodes(cause, depth + 1));
  if (Array.isArray(errors)) for (const e of errors) out.push(...errorCodes(e, depth + 1));
  return out;
}

/** Whether a fetch error proves the request never reached the server. */
export function failedBeforeSending(error: unknown): boolean {
  const codes = errorCodes(error);
  return codes.length > 0 && codes.every((c) => NOT_SENT.has(c));
}

/** Whether a response status may be retried (docs/DESIGN.md section 7). */
export function shouldRetryStatus(method: string, status: number, keyed = false): boolean {
  // 429 guarantees the request was not processed, so even POST and PATCH retry.
  if (status === 429) return true;
  if (!IDEMPOTENT.has(method) && !keyed) return false;
  return status === 408 || status >= 500;
}

/** Whether a response is the 409 that says the first request with this key is still running. */
function isKeyInProgress(status: number, text: string): boolean {
  if (status !== 409) return false;
  try {
    const body: unknown = JSON.parse(text);
    return isRecord(body) && body.code === "idempotency_key_in_progress";
  } catch {
    return false;
  }
}

/** Milliseconds to wait from a `Retry-After` header (seconds or HTTP date), capped at 60 s. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  let ms: number;
  if (/^[+-]?\d+(\.\d+)?$/.test(text)) ms = Number(text) * 1000;
  else {
    const date = Date.parse(text);
    if (Number.isNaN(date)) return undefined;
    ms = date - now;
  }
  return Math.max(0, Math.min(ms, MAX_RETRY_AFTER));
}

/** Exponential backoff from 0.5 s with full jitter, capped at 8 s. */
export function retryDelay(retriesTaken: number, random: () => number = Math.random): number {
  const ceiling = Math.min(MAX_RETRY_DELAY, INITIAL_RETRY_DELAY * 2 ** retriesTaken);
  return random() * ceiling;
}

/**
 * Call `onAbort` once when the first of `signals` aborts; returns the function
 * that removes the listeners. (`AbortSignal.any` needs Node.js 20.3.)
 */
function onAnyAbort(
  signals: readonly AbortSignal[],
  onAbort: (signal: AbortSignal) => void,
): () => void {
  const listeners = signals.map((signal) => {
    const listener = (): void => {
      unlink();
      onAbort(signal);
    };
    signal.addEventListener("abort", listener, { once: true });
    return { signal, listener };
  });
  const unlink = (): void => {
    for (const { signal, listener } of listeners) signal.removeEventListener("abort", listener);
  };
  return unlink;
}

function sleep(ms: number, signals: readonly AbortSignal[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = signals.find((s) => s.aborted);
    if (aborted) {
      reject(abortError(aborted));
      return;
    }
    const timer = setTimeout(() => {
      unlink();
      resolve();
    }, ms);
    const unlink = onAnyAbort(signals, (signal) => {
      clearTimeout(timer);
      reject(abortError(signal));
    });
  });
}

function abortError(signal: AbortSignal): APIConnectionError {
  return new APIConnectionError("Request was aborted.", { cause: signal.reason });
}

function validateBaseURL(name: string, value: string): { url: string; origin: string } {
  // The value is never quoted: an API key passed in the wrong option must not reach the logs.
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigurationError(`${name} must be an absolute http(s) URL.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ConfigurationError(`${name} must be an absolute http(s) URL.`);
  }
  if (parsed.username || parsed.password) {
    throw new ConfigurationError(`${name} must not contain credentials.`);
  }
  if (parsed.search || parsed.hash) {
    throw new ConfigurationError(`${name} must not have a query string or fragment.`);
  }
  return { url: parsed.href.replace(/\/+$/, ""), origin: parsed.origin };
}

function scalarText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value);
}

/** Encode one path parameter value; refuses empty ids, dot segments, and lone surrogates. */
function encodePathSegment(name: string, value: unknown): string {
  if (value === undefined || value === null) {
    throw new ConfigurationError(`The path parameter ${name} is required.`);
  }
  const text = scalarText(value);
  if (text === "" || text === "." || text === "..") {
    throw new ConfigurationError(
      `The path parameter ${name} must be a non-empty id, got ${JSON.stringify(text)}.`,
    );
  }
  try {
    return encodeURIComponent(text);
  } catch {
    // A lone surrogate has no UTF-8 form.
    throw new ConfigurationError(`The path parameter ${name} is not valid Unicode text.`);
  }
}

interface CompiledOperation {
  /** Static literal path segments around `{param}` placeholders (length === pathParams.length + 1). */
  readonly pathParts: readonly string[];
  /** Path parameter names in template order. */
  readonly pathParams: readonly string[];
  /** Pre-normalized `[paramKey, wireName]` query entries, or `null` when the op has no query params. */
  readonly queryEntries: readonly (readonly [string, string])[] | null;
  /** Pre-built file field set, or `null` when the op has no file fields. */
  readonly fileSet: ReadonlySet<string> | null;
}

const COMPILED_OPS = new WeakMap<OperationSpec, CompiledOperation>();

function compileOperation(op: OperationSpec): CompiledOperation {
  let compiled = COMPILED_OPS.get(op);
  if (compiled) return compiled;
  const pathParts: string[] = [];
  const pathParams: string[] = [];
  let cursor = 0;
  for (const match of op.path.matchAll(/\{([^}]+)\}/g)) {
    pathParts.push(op.path.slice(cursor, match.index));
    pathParams.push(match[1] ?? "");
    cursor = match.index + match[0].length;
  }
  pathParts.push(op.path.slice(cursor));
  const queryEntries = op.query?.length
    ? op.query.map((q): readonly [string, string] =>
        typeof q === "string" ? [q, q] : [q[0], q[1]],
      )
    : null;
  const fileSet = op.files?.length ? new Set(op.files) : null;
  compiled = { pathParts, pathParams, queryEntries, fileSet };
  COMPILED_OPS.set(op, compiled);
  return compiled;
}

// Visible ASCII: what an API key or token can be without breaking the header it goes in.
const HEADER_TOKEN = /^[\x21-\x7e]+$/;
const CREDENTIAL_HEADERS = ["x-api-key", "authorization"];
const EMPTY_SIGNALS: readonly AbortSignal[] = [];
const EMPTY_SET: ReadonlySet<string> = new Set();

/** `headers.set`, with an error that names the header but never echoes its value. */
function setHeader(headers: Headers, name: string, value: string): void {
  try {
    headers.set(name, value);
  } catch {
    // Not chained: the runtime's error quotes the value, which may be a secret.
    throw new ConfigurationError(
      `The header ${JSON.stringify(name)} cannot be sent: its name or value has characters HTTP headers do not allow.`,
    );
  }
}

const OBJECT_PROTO = Object.prototype;
const NOT_BOXED = Symbol();
const isRawJSON: ((value: unknown) => boolean) | undefined = (
  JSON as { isRawJSON?: (value: unknown) => boolean }
).isRawJSON;

function unboxPrimitive(value: object): unknown {
  let n: number;
  try {
    n = Number.prototype.valueOf.call(value);
  } catch {
    try {
      return String.prototype.valueOf.call(value);
    } catch {
      try {
        return Boolean.prototype.valueOf.call(value);
      } catch {
        try {
          BigInt.prototype.valueOf.call(value);
        } catch {
          return NOT_BOXED;
        }
        throw new TypeError("a BigInt cannot be sent as JSON");
      }
    }
  }
  if (!Number.isFinite(n)) throw new TypeError(`${n} cannot be sent as JSON`);
  return n;
}

function setOwnDataProperty(out: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    out[key] = value;
  }
}

function snapshotObject(value: object, depth: number, stripToJSON: boolean): unknown {
  // Spread copies own enumerable properties via V8's fast object-clone path,
  // invoking any getter or Proxy `get` trap once so `JSON.stringify` never reads `value` again.
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  if (stripToJSON && typeof out.toJSON === "function") {
    delete out.toJSON;
  }
  for (const key in out) {
    const v = out[key];
    if (v === null || typeof v === "string" || typeof v === "boolean" || v === undefined) continue;
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new TypeError(`${v} cannot be sent as JSON`);
      continue;
    }
    if (typeof v === "object" || typeof v === "function") {
      setOwnDataProperty(out, key, snapshotJsonValue(v, key, depth + 1));
    } else if (typeof v === "bigint") {
      throw new TypeError("a BigInt cannot be sent as JSON");
    }
  }
  return out;
}

function snapshotArray(value: readonly unknown[], depth: number): unknown[] {
  const len = value.length;
  const out = new Array<unknown>(len);
  for (let i = 0; i < len; i++) {
    const item = value[i];
    if (
      item === null ||
      typeof item === "string" ||
      typeof item === "boolean" ||
      item === undefined
    ) {
      out[i] = item;
    } else if (typeof item === "number") {
      if (!Number.isFinite(item)) throw new TypeError(`${item} cannot be sent as JSON`);
      out[i] = item;
    } else if (typeof item === "object" || typeof item === "function") {
      out[i] = snapshotJsonValue(item, `${i}`, depth + 1);
    } else if (typeof item === "bigint") {
      throw new TypeError("a BigInt cannot be sent as JSON");
    } else {
      out[i] = undefined;
    }
  }
  return out;
}

function snapshotAfterToJSON(value: unknown, depth: number): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    value === undefined
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${value} cannot be sent as JSON`);
    return value;
  }
  if (typeof value === "bigint") throw new TypeError("a BigInt cannot be sent as JSON");
  if (typeof value !== "object") return undefined;
  if (depth > 64) return snapshotDeepJsonValue(value, "", new Set(), false);
  if (Array.isArray(value)) return snapshotArray(value as readonly unknown[], depth);
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== OBJECT_PROTO) {
    if (proto === null) {
      if (isRawJSON?.(value)) return value;
    } else {
      const unboxed = unboxPrimitive(value);
      if (unboxed !== NOT_BOXED) return unboxed;
    }
  }
  return snapshotObject(value, depth, true);
}

function snapshotDeepJsonValue(
  value: unknown,
  key: string,
  seen: Set<object>,
  allowToJSON: boolean,
): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    value === undefined
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${value} cannot be sent as JSON`);
    return value;
  }
  if (typeof value === "bigint") throw new TypeError("a BigInt cannot be sent as JSON");
  if (typeof value !== "object" && typeof value !== "function") return undefined;
  if (allowToJSON) {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      return snapshotDeepJsonValue(
        (toJSON as (k: string) => unknown).call(value, key),
        key,
        seen,
        false,
      );
    }
  }
  if (typeof value === "function") return undefined;
  if (seen.has(value)) throw new TypeError("Converting circular structure to JSON");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value as readonly unknown[];
      const out = new Array<unknown>(items.length);
      for (let i = 0; i < items.length; i++) {
        out[i] = snapshotDeepJsonValue(items[i], `${i}`, seen, true);
      }
      return out;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== OBJECT_PROTO) {
      if (proto === null) {
        if (isRawJSON?.(value)) return value;
      } else {
        const unboxed = unboxPrimitive(value);
        if (unboxed !== NOT_BOXED) return unboxed;
      }
    }
    const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    if (!allowToJSON && typeof out.toJSON === "function") {
      delete out.toJSON;
    }
    for (const prop in out) {
      const v = out[prop];
      if (typeof v === "number") {
        if (!Number.isFinite(v)) throw new TypeError(`${v} cannot be sent as JSON`);
      } else if (typeof v === "bigint") {
        throw new TypeError("a BigInt cannot be sent as JSON");
      } else if ((typeof v === "object" && v !== null) || typeof v === "function") {
        setOwnDataProperty(out, prop, snapshotDeepJsonValue(v, prop, seen, true));
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Validate `value` in a single read into plain data objects/arrays so `JSON.stringify`
 * can always take V8's fast C++ path without a JS replacer and without re-reading
 * getters, Proxy `get` traps, or `toJSON`.
 */
function snapshotJsonValue(value: unknown, key: string, depth: number): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    value === undefined
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${value} cannot be sent as JSON`);
    return value;
  }
  if (typeof value === "bigint") throw new TypeError("a BigInt cannot be sent as JSON");
  if (typeof value !== "object") {
    if (typeof value !== "function") return undefined;
    if (depth > 64) {
      return snapshotDeepJsonValue(value, key, new Set(), true);
    }
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      return snapshotAfterToJSON((toJSON as (k: string) => unknown).call(value, key), depth + 1);
    }
    return undefined;
  }
  if (depth > 64) {
    return snapshotDeepJsonValue(value, key, new Set(), true);
  }
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === "function") {
    return snapshotAfterToJSON((toJSON as (k: string) => unknown).call(value, key), depth + 1);
  }
  if (Array.isArray(value)) {
    return snapshotArray(value as readonly unknown[], depth);
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== OBJECT_PROTO) {
    if (proto === null) {
      if (isRawJSON?.(value)) return value;
    } else {
      const unboxed = unboxPrimitive(value);
      if (unboxed !== NOT_BOXED) return unboxed;
    }
  }
  return snapshotObject(value, depth, false);
}

function jsonBody(value: unknown): string {
  try {
    return JSON.stringify(snapshotJsonValue(value, "", 0));
  } catch (error) {
    throw new DiditError(`The request body cannot be sent as JSON: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

function isBlank(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 0x20 || (c !== 0x20 && c !== 0x0a && c !== 0x0d && c !== 0x09)) return false;
  }
  return true;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function multipartBody(
  fields: Record<string, unknown>,
  fileFields: ReadonlySet<string>,
): Promise<FormData> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    // Only the operation's file fields carry files (a Blob is a file anywhere):
    // a metadata object that happens to have a `data` key stays JSON text.
    const isFile = fileFields.has(key) || value instanceof Blob;
    if (isFile) {
      const files = Array.isArray(value) ? (value as Uploadable[]) : [value as Uploadable];
      for (const file of files) {
        const prepared = await prepareFile(file);
        form.append(key, prepared.blob, prepared.filename);
      }
    } else if (value instanceof Date) {
      form.append(key, value.toISOString());
    } else if (typeof value === "object") {
      // The API reads structured values in multipart requests as JSON text.
      form.append(key, jsonBody(value));
    } else {
      form.append(key, scalarText(value));
    }
  }
  return form;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Sends the requests of every generated resource method. Use {@link Didit},
 * which adds the resources.
 */
export class APIClient {
  /** Base URL of the verification API. */
  readonly baseURL: string;
  /** Base URL of the account management API. */
  readonly accountBaseURL: string;
  readonly organizationId: string | undefined;
  readonly applicationId: string | undefined;
  /** Milliseconds per attempt. */
  readonly timeout: number;
  readonly maxRetries: number;
  /** Date-time decoding plans of the named response types; set by the generated resources. */
  protected readonly datePlans: Readonly<Record<string, DatePlan>> = {};

  // Private fields: never enumerable, so logging the client never shows the key.
  readonly #options: ClientOptions;
  readonly #apiKey: string | undefined;
  readonly #accountToken: string | undefined;
  readonly #origin: string;
  readonly #accountOrigin: string;
  readonly #fetch: Fetch;
  readonly #logLevel: LogLevel;
  readonly #logger: Logger;
  readonly #secrets: readonly string[];
  #validatedDefaultHeaders: readonly (readonly [string, string])[] | undefined;

  constructor(options: ClientOptions = {}) {
    this.#options = { ...options };
    this.#apiKey = options.apiKey ?? readEnv("DIDIT_API_KEY");
    // An empty token counts as none.
    this.#accountToken = options.accountToken || undefined;
    this.organizationId = options.organizationId ?? readEnv("DIDIT_ORGANIZATION_ID");
    this.applicationId = options.applicationId ?? readEnv("DIDIT_APPLICATION_ID");
    const base = validateBaseURL("baseURL", options.baseURL ?? DEFAULT_BASE_URL);
    const account = validateBaseURL(
      "accountBaseURL",
      options.accountBaseURL ?? DEFAULT_ACCOUNT_BASE_URL,
    );
    this.baseURL = base.url;
    this.#origin = base.origin;
    this.accountBaseURL = account.url;
    this.#accountOrigin = account.origin;
    const timeout = options.timeout ?? DEFAULT_TIMEOUT;
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new ConfigurationError("timeout must be a positive number of milliseconds.");
    }
    this.timeout = timeout;
    const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new ConfigurationError("maxRetries must be an integer, 0 or more.");
    }
    this.maxRetries = maxRetries;
    const fetchImpl = options.fetch ?? (globalThis as { fetch?: Fetch }).fetch;
    if (typeof fetchImpl !== "function") {
      throw new ConfigurationError("No fetch implementation: pass one as the fetch option.");
    }
    this.#fetch = fetchImpl;
    this.#logLevel = options.logLevel ?? envLogLevel();
    this.#logger = options.logger ?? {
      debug: (message: string) => {
        console.debug(message);
      },
    };
    const secrets: string[] = [];
    if (this.#apiKey) secrets.push(this.#apiKey);
    if (this.#accountToken) secrets.push(this.#accountToken);
    this.#secrets = secrets;
  }

  /** The options this client was created with, merged with `overrides` (for `withOptions`). */
  protected mergedOptions(overrides: ClientOptions): ClientOptions {
    return { ...this.#options, ...overrides };
  }

  // Requests -------------------------------------------------------------------

  /** Send one operation and parse its response. Used by the generated resources. */
  request<T>(
    op: OperationSpec,
    pathArgs: readonly string[],
    params: unknown,
    options?: RequestOptions,
  ): APIPromise<T> {
    const raw = this.#prepareAndSend(op, pathArgs, params, options);
    return new APIPromise<T>(raw, (r) => this.#parse<T>(op, r));
  }

  /** Send a list operation; the result can be awaited or iterated with `for await`. */
  requestPage<R, Item>(
    op: OperationSpec,
    pathArgs: readonly string[],
    params: unknown,
    options?: RequestOptions,
  ): PagePromise<R, Item> {
    const prepared = Promise.resolve().then(() => this.#prepare(op, pathArgs, params, options));
    const raw = prepared.then((p) => this.#send(p));
    return new PagePromise<R, Item>(raw, async (r) => this.#page<R, Item>(op, await prepared, r));
  }

  async #prepareAndSend(
    op: OperationSpec,
    pathArgs: readonly string[],
    params: unknown,
    options?: RequestOptions,
  ): Promise<RawResponse> {
    const prepared = await this.#prepare(op, pathArgs, params, options);
    return this.#send(prepared);
  }

  async #page<R, Item>(
    op: OperationSpec,
    prepared: PreparedRequest,
    raw: RawResponse,
  ): Promise<Page<R, Item>> {
    const invalid = (message: string, response: Response): APIResponseValidationError =>
      new APIResponseValidationError(message, response.status, response.headers);
    const build = async (current: string, response: RawResponse): Promise<Page<R, Item>> => {
      const body = await this.#parse<R>(op, response);
      if (!isRecord(body)) {
        throw invalid("The API returned a list response that is not an object.", response.response);
      }
      const fetchNext = async (next: string, seen: Set<string>): Promise<Page<R, Item>> => {
        let target: URL;
        try {
          target = new URL(next, current);
        } catch {
          throw invalid("The API returned an invalid pagination link.", response.response);
        }
        if (
          (target.protocol !== "https:" && target.protocol !== "http:") ||
          target.origin !== prepared.origin
        ) {
          throw invalid(
            `Refusing to follow a pagination link to another origin (${target.origin}); ` +
              `the credentials are only sent to ${prepared.origin}.`,
            response.response,
          );
        }
        // The fragment never reaches the server, so it cannot make a page new.
        target.hash = "";
        if (seen.has(target.href)) {
          throw invalid(
            "The API returned a pagination link that repeats an earlier page.",
            response.response,
          );
        }
        seen.add(target.href);
        const nextRaw = await this.#send({
          ...prepared,
          method: "GET",
          url: target.href,
          body: undefined,
        });
        return build(target.href, nextRaw);
      };
      return makePage<R, Item>(body, current, fetchNext);
    };
    return build(prepared.url, raw);
  }

  #defaultHeaders(): readonly (readonly [string, string])[] {
    if (this.#validatedDefaultHeaders !== undefined) return this.#validatedDefaultHeaders;
    const raw = this.#options.defaultHeaders;
    if (!raw) {
      this.#validatedDefaultHeaders = [];
      return this.#validatedDefaultHeaders;
    }
    const probe = new Headers();
    const out: [string, string][] = [];
    for (const [name, value] of Object.entries(raw)) {
      setHeader(probe, name, value);
      const lower = name.toLowerCase();
      // A client-wide default never counts as an idempotency key or credential.
      if (lower !== "idempotency-key" && lower !== "x-api-key" && lower !== "authorization") {
        out.push([name, value]);
      }
    }
    this.#validatedDefaultHeaders = out;
    return out;
  }

  #prepare(
    op: OperationSpec,
    pathArgs: readonly string[],
    params: unknown,
    options?: RequestOptions,
  ): PreparedRequest | Promise<PreparedRequest> {
    const compiled = compileOperation(op);
    const account = op.api === "account";
    const base = account ? this.accountBaseURL : this.baseURL;
    const origin = account ? this.#accountOrigin : this.#origin;

    // Path: application scope first, then the positional ids in template order.
    let encodedPath: string;
    if (compiled.pathParams.length === 0) {
      encodedPath = op.path;
    } else {
      const appScoped = op.scope === "application";
      if (appScoped && (!this.organizationId || !this.applicationId)) {
        throw new ConfigurationError(
          "This method is application scoped: pass organizationId and applicationId to the client " +
            "(or set DIDIT_ORGANIZATION_ID and DIDIT_APPLICATION_ID).",
        );
      }
      let built = compiled.pathParts[0] ?? "";
      let argIndex = 0;
      for (let i = 0; i < compiled.pathParams.length; i++) {
        const name = compiled.pathParams[i] ?? "";
        let value: unknown;
        if (appScoped && name === "organization_id") value = this.organizationId;
        else if (appScoped && name === "application_id") value = this.applicationId;
        else value = pathArgs[argIndex++];
        built += encodePathSegment(name, value) + (compiled.pathParts[i + 1] ?? "");
      }
      encodedPath = built;
    }

    // Credentials, checked before anything is sent.
    const auth = op.auth ?? "api_key";
    const apiKey = this.#apiKey;
    const accountToken = this.#accountToken;
    if (auth === "api_key") {
      if (!apiKey) {
        throw new ConfigurationError(
          "No API key: pass apiKey to the client or set the DIDIT_API_KEY environment variable.",
        );
      }
      if (!HEADER_TOKEN.test(apiKey)) {
        throw new ConfigurationError(
          "The API key has characters an API key cannot have (spaces, line breaks or non-ASCII); copy it again from the console.",
        );
      }
    } else if (auth === "account_token") {
      if (!accountToken) {
        throw new ConfigurationError(
          "This account method needs an account token: call didit.account.login(...) and pass its " +
            "access_token as accountToken (didit.withOptions({ accountToken })).",
        );
      }
      if (!HEADER_TOKEN.test(accountToken)) {
        throw new ConfigurationError(
          "The account token has characters a token cannot have (spaces, line breaks or non-ASCII).",
        );
      }
    }

    // Query string and body fields.
    let searchParams: URLSearchParams | undefined;
    const hasQueryEntries = compiled.queryEntries !== null;
    const hasExtraBody = options?.body !== undefined;
    const paramsIsRecord = isRecord(params);
    const needsFieldsCopy =
      op.body !== "whole" &&
      (hasQueryEntries || hasExtraBody || (op.body !== undefined && !paramsIsRecord));
    const fields: Record<string, unknown> = needsFieldsCopy
      ? paramsIsRecord
        ? { ...params }
        : {}
      : paramsIsRecord
        ? params
        : {};

    if (compiled.queryEntries !== null) {
      for (const [key, wire] of compiled.queryEntries) {
        const value = fields[key];
        if (value !== undefined) Reflect.deleteProperty(fields, key);
        if (value === undefined || value === null) continue;
        searchParams ??= new URLSearchParams();
        if (Array.isArray(value)) {
          for (const item of value as unknown[]) searchParams.append(wire, scalarText(item));
        } else {
          searchParams.append(wire, scalarText(value));
        }
      }
    }
    if (options?.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== null) {
          searchParams ??= new URLSearchParams();
          searchParams.append(key, scalarText(value));
        }
      }
    }
    const qs = searchParams?.toString();
    const url = qs ? `${base}${encodedPath}?${qs}` : `${base}${encodedPath}`;

    const headers = new Headers();
    headers.set("Accept", op.accept ?? "application/json");
    headers.set("User-Agent", userAgent());
    headers.set("X-Didit-Client", clientHeader());
    for (const [name, value] of this.#defaultHeaders()) headers.set(name, value);

    // Body serialization: synchronous for JSON/empty, async only for multipart uploads.
    let body: string | undefined;
    let multipartFiles: ReadonlySet<string> | undefined;
    if (op.body === "whole") {
      if (params !== undefined) {
        body = jsonBody(params);
        headers.set("Content-Type", "application/json");
      }
    } else if (op.body !== undefined) {
      if (options?.body) Object.assign(fields, options.body);
      const files = compiled.fileSet ?? EMPTY_SET;
      let multipart = op.body === "multipart";
      if (!multipart && op.body === "auto" && files.size > 0) {
        for (const name of files) {
          if (isUploadable(fields[name])) {
            multipart = true;
            break;
          }
        }
      }
      if (multipart) {
        multipartFiles = files;
      } else {
        body = jsonBody(fields);
        headers.set("Content-Type", "application/json");
      }
    }

    // Per-request headers and idempotency key (applied after Content-Type so callers can override or clear it).
    let key: unknown = options?.idempotencyKey;
    let hasPerRequestHeaders = false;
    if (options?.headers) {
      hasPerRequestHeaders = true;
      for (const [name, value] of Object.entries(options.headers)) {
        if (name.toLowerCase() === "idempotency-key") {
          if (key === undefined && value !== undefined && value !== null) key = value;
          continue;
        }
        if (value === null) headers.delete(name);
        else if (value !== undefined) setHeader(headers, name, value);
      }
    }
    // 1 to 255 printable ASCII characters (space to "~") that neither start nor end with a space: the key
    // travels as an HTTP header value that the server trims.
    if (key !== undefined && (typeof key !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(key))) {
      throw new ConfigurationError(
        "idempotencyKey must be a string of 1 to 255 printable ASCII characters " +
          "that neither start nor end with a space.",
      );
    }
    let keyed = false;
    if (typeof key === "string" && KEY_METHODS.has(op.method)) {
      keyed = true;
      setHeader(headers, "Idempotency-Key", key);
    }

    // Credentials last, so no default or per-request header can replace, remove
    // or redirect them: each only ever goes to the origin of the API it belongs to.
    if (hasPerRequestHeaders) {
      for (const name of CREDENTIAL_HEADERS) headers.delete(name);
    }
    if (auth === "api_key") headers.set("x-api-key", apiKey ?? "");
    else if (auth === "account_token") headers.set("Authorization", `Bearer ${accountToken ?? ""}`);

    const timeout = options?.timeout ?? this.timeout;
    if (!Number.isFinite(timeout) || timeout <= 0) {
      throw new ConfigurationError("timeout must be a positive number of milliseconds.");
    }
    const maxRetries = options?.maxRetries ?? this.maxRetries;
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new ConfigurationError("maxRetries must be an integer, 0 or more.");
    }
    const clientFetchOptions = this.#options.fetchOptions;
    const reqFetchOptions = options?.fetchOptions;
    const fetchOptions =
      clientFetchOptions && reqFetchOptions
        ? { ...clientFetchOptions, ...reqFetchOptions }
        : (reqFetchOptions ?? clientFetchOptions);

    // The fetch gets its own signal (timeouts), so each of these is listened to instead.
    let signals: readonly AbortSignal[] = EMPTY_SIGNALS;
    const s1 = options?.signal;
    const s2 = clientFetchOptions?.signal;
    const s3 = reqFetchOptions?.signal;
    if (s1 || s2 || s3) {
      const list: AbortSignal[] = [];
      if (s1) list.push(s1);
      if (s2 && !list.includes(s2)) list.push(s2);
      if (s3 && !list.includes(s3)) list.push(s3);
      signals = list;
    }

    if (multipartFiles !== undefined) {
      return multipartBody(fields, multipartFiles).then((formData) => ({
        method: op.method,
        url,
        origin,
        headers,
        body: formData,
        timeout,
        maxRetries,
        keyed,
        signals,
        fetchOptions,
      }));
    }
    return {
      method: op.method,
      url,
      origin,
      headers,
      body,
      timeout,
      maxRetries,
      keyed,
      signals,
      fetchOptions,
    };
  }

  #log(
    method: string,
    url: string,
    started: number,
    attempt: number,
    response?: Response,
    error?: string,
  ): void {
    if (this.#logLevel !== "debug") return;
    const line: Parameters<typeof formatLogLine>[0] = {
      method,
      url,
      status: response ? response.status : null,
      durationMs: Date.now() - started,
      requestId: response ? requestIdOf(response.headers) : null,
      attempt,
    };
    if (error !== undefined) line.error = error;
    this.#logger.debug(formatLogLine(line));
  }

  /** Send with retries; resolves with a 2xx response whose body is not read yet. */
  async #send(prepared: PreparedRequest): Promise<RawResponse> {
    const { method, signals } = prepared;
    const hasSignals = signals.length > 0;
    const debug = this.#logLevel === "debug";
    for (let attempt = 0; ; attempt++) {
      if (hasSignals) {
        const before = signals.find((s) => s.aborted);
        if (before) throw abortError(before);
      }
      const controller = new AbortController();
      const timedOut = { value: false };
      const timer = setTimeout(() => {
        timedOut.value = true;
        controller.abort();
      }, prepared.timeout);
      const unlink = hasSignals
        ? onAnyAbort(signals, () => {
            controller.abort();
          })
        : undefined;
      const done = (): void => {
        clearTimeout(timer);
        unlink?.();
      };
      const started = debug ? Date.now() : 0;
      let response: Response;
      try {
        response = await this.#fetchFollowingRedirects(prepared, controller.signal);
      } catch (error) {
        done();
        if (hasSignals) {
          const cancelled = signals.find((s) => s.aborted);
          if (cancelled) throw abortError(cancelled);
        }
        if (debug) {
          this.#log(
            method,
            prepared.url,
            started,
            attempt,
            undefined,
            timedOut.value ? "timeout" : "connection error",
          );
        }
        const safe = IDEMPOTENT.has(method) || prepared.keyed;
        const retry = timedOut.value ? safe : safe || failedBeforeSending(error);
        if (retry && attempt < prepared.maxRetries) {
          await sleep(retryDelay(attempt), signals);
          continue;
        }
        if (timedOut.value) throw new APITimeoutError(undefined, { cause: error });
        if (error instanceof DiditError) throw error;
        throw new APIConnectionError(undefined, { cause: error });
      }
      if (debug) this.#log(method, prepared.url, started, attempt, response);
      if (response.status >= 200 && response.status < 300) {
        return { response, done, timedOut: () => timedOut.value };
      }

      // An error status: read the body (still under the timeout) for the error.
      let text = "";
      try {
        text = await response.text();
      } catch {
        // Keep what we have; the status says enough.
      } finally {
        done();
      }
      if (
        (shouldRetryStatus(method, response.status, prepared.keyed) ||
          (prepared.keyed && isKeyInProgress(response.status, text))) &&
        attempt < prepared.maxRetries
      ) {
        const wait = parseRetryAfter(response.headers.get("retry-after")) ?? retryDelay(attempt);
        await sleep(wait, signals);
        continue;
      }
      let body: unknown = text === "" ? null : text;
      try {
        if (text) body = JSON.parse(text);
      } catch {
        // Not JSON: keep the text.
      }
      throw makeStatusError(response.status, body, response.headers, this.#secrets);
    }
  }

  /**
   * fetch with `redirect: "manual"`: the API key must never follow a redirect to
   * another origin, so only same-origin redirects of GET and HEAD are followed.
   */
  async #fetchFollowingRedirects(
    prepared: PreparedRequest,
    signal: AbortSignal,
  ): Promise<Response> {
    let url = prepared.url;
    for (let hop = 0; ; hop++) {
      const init: RequestInit = prepared.fetchOptions
        ? {
            ...prepared.fetchOptions,
            method: prepared.method,
            headers: prepared.headers,
            signal,
            redirect: "manual",
          }
        : {
            method: prepared.method,
            headers: prepared.headers,
            signal,
            redirect: "manual",
          };
      if (prepared.body !== undefined) init.body = prepared.body;
      const response = await this.#fetch(url, init);
      if (!isRedirectStatus(response.status)) return response;
      const location = response.headers.get("location");
      if (
        location === null ||
        hop >= MAX_REDIRECTS ||
        (prepared.method !== "GET" && prepared.method !== "HEAD")
      ) {
        return response;
      }
      const target = new URL(location, url);
      if (target.origin !== prepared.origin) return response;
      await response.body?.cancel();
      url = target.href;
    }
  }

  async #parse<T>(op: OperationSpec, raw: RawResponse): Promise<T> {
    const { response } = raw;
    try {
      if (op.response === "none") {
        await response.body?.cancel();
        return undefined as T;
      }
      if (op.response === "binary") {
        const blob = await response.blob();
        const type = response.headers.get("content-type");
        return (type && blob.type !== type ? new Blob([blob], { type }) : blob) as T;
      }
      const text = await response.text();
      if (response.status === 204 || text.length === 0 || isBlank(text)) return null as T;
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch (error) {
        throw new APIResponseValidationError(
          `The API returned a ${response.status} response that is not JSON.`,
          response.status,
          response.headers,
          { cause: error },
        );
      }
      return decodeDates(
        data,
        op.datesByStatus?.[response.status] ?? op.dates,
        this.datePlans,
      ) as T;
    } catch (error) {
      if (error instanceof DiditError) throw error;
      if (raw.timedOut()) throw new APITimeoutError(undefined, { cause: error });
      // Reading the body failed: the connection broke.
      throw new APIConnectionError("The connection failed while reading the response.", {
        cause: error,
      });
    } finally {
      raw.done();
    }
  }
}
