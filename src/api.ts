import { randomUUID } from "node:crypto";

const DEFAULT_BASE_URL = "https://api.porkbun.com/api/json/v3";
const DEFAULT_DOCS_BASE_URL = "https://porkbun.com";

export interface PorkbunConfig {
  apiKey: string;
  secretApiKey: string;
  baseUrl: string;
  /** Website host serving the public docs (/llms, /llms/<topic>, /llms-full.txt). */
  docsBaseUrl: string;
  userAgent: string;
  /**
   * OAuth access token (pbo_at_…) for the hosted connector. When set it is sent
   * as `Authorization: Bearer` and takes the place of the key pair — the API
   * resolves it to the connection's own key.
   */
  bearerToken?: string;
  /**
   * Set by the hosted connector when it calls the API with a customer's own key
   * pair. Adds `X-Porkbun-Connector: 1`, which the API honours only from the
   * connector's own address, so the shared connector IP is not scored as the
   * customer's.
   */
  viaConnector?: boolean;
  /**
   * Hosted connector: aborted when the client that asked goes away, so upstream
   * calls made for it stop instead of running on with nobody waiting.
   */
  signal?: AbortSignal;
  /**
   * Hosted connector: an anonymous id for whoever is calling (the connection id
   * from /ping, or a hash of the credential). Sent only on the keyless public
   * endpoints, as `X-Porkbun-Connector-Caller`, so the API can count its per-IP
   * limits per caller there: every hosted user shares the connector's address.
   */
  callerId?: string;
  /** Hosted connector: a lower limit on the size of one API answer than LIMITS.api (many callers, one process). */
  maxApiBytes?: number;
}

// ── Bounded upstream requests ────────────────────────────────────────────────
//
// Every request this server makes goes through boundedFetch: it gives up after a
// time limit, stops reading after a size limit, and stops when the caller's
// signal aborts. Before 2026-12-29 only the hosted /ping check had a timeout and
// nothing had a size limit, so the hosted connector (one Node process) held as
// much as an upstream cared to send, for as long as it cared to take, once per
// call in flight (bug bounty HS 3556961879).
export interface FetchLimits {
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
}

export const LIMITS = {
  docs: { timeoutMs: 15_000, maxBytes: 4 * 1024 * 1024 },
  publicApi: { timeoutMs: 30_000, maxBytes: 4 * 1024 * 1024 },
  // Purchases and transfers answer slowly; invoices and file listings are the big ones.
  api: { timeoutMs: 120_000, maxBytes: 16 * 1024 * 1024 },
} as const;

/**
 * Tool arguments become path segments (a record id, a host, an agent id). Each is percent-encoded,
 * which leaves "." and ".." as they are, and fetch then resolves them: `/dns/delete/example.com/..`
 * went out as `/dns/delete/`. Segments could only be removed, never added, so no other endpoint was
 * reachable, but a request must be the one the tool describes. Empty segments are refused the same way.
 */
export function assertPlainPath(path: string): void {
  // No endpoint takes a path and query anywhere near this long, and building and parsing a
  // megabyte of percent-encoded text is time on the one thread.
  if (path.length > 8192) throw new Error("The arguments of this call are too long to send. Nothing was sent.");
  const q = path.indexOf("?");
  const segments = (q < 0 ? path : path.slice(0, q)).replace(/^\//, "").split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === ".." || /^(\.|%2e){1,2}$/i.test(seg))
      throw new Error('An id, name or host in this call is empty, "." or "..", which cannot be right. Nothing was sent.');
  }
}

export async function boundedFetch(url: string, init: RequestInit, limits: FetchLimits): Promise<{ res: Response; text: string }> {
  const timeout = AbortSignal.timeout(limits.timeoutMs);
  const signal = limits.signal ? AbortSignal.any([timeout, limits.signal]) : timeout;
  let res: Response;
  try {
    // Redirects are never followed: the API does not send any, and following one would carry the
    // caller's key pair (headers and body) to wherever it pointed.
    res = await fetch(url, { redirect: "manual", ...init, signal });
  } catch (err) {
    if (timeout.aborted) throw new Error(`Porkbun did not answer within ${Math.round(limits.timeoutMs / 1000)} seconds. Nothing is known about the result: check before retrying a change.`);
    if (limits.signal?.aborted) throw new Error("The request was cancelled.");
    throw err;
  }
  if (res.status >= 300 && res.status < 400 && init.redirect === undefined) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Porkbun answered with a redirect (HTTP ${res.status}), which is not followed. Nothing was done.`);
  }
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limits.maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`The response was too large to return (${declared} bytes; the limit is ${limits.maxBytes}). Ask for less: a filter, a smaller page or fewer items.`);
  }
  if (!res.body) return { res, text: "" };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limits.maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`The response was too large to return (over ${limits.maxBytes} bytes). Ask for less: a filter, a smaller page or fewer items.`);
      }
      chunks.push(value);
    }
  } catch (err) {
    if (timeout.aborted) throw new Error(`Porkbun did not finish answering within ${Math.round(limits.timeoutMs / 1000)} seconds. Nothing is known about the result: check before retrying a change.`);
    if (limits.signal?.aborted) throw new Error("The request was cancelled.");
    throw err;
  }
  return { res, text: Buffer.concat(chunks).toString("utf8") };
}

// Documentation pages change with a deploy, not by the minute, and the full
// reference is over half a megabyte: one copy is kept for a few minutes and
// shared, and callers asking for the same page at the same moment share one
// download.
const DOC_CACHE_MS = 5 * 60_000;
const DOC_CACHE_MAX = 64;
const docCache = new Map<string, { until: number; text: string }>();
const docInFlight = new Map<string, Promise<string>>();

export function loadConfig(): PorkbunConfig {
  const apiKey = process.env.PORKBUN_API_KEY?.trim() ?? "";
  const secretApiKey = process.env.PORKBUN_SECRET_API_KEY?.trim() ?? "";
  const baseUrl = (process.env.PORKBUN_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/$/, "");
  const docsBaseUrl = (process.env.PORKBUN_DOCS_BASE?.trim() || DEFAULT_DOCS_BASE_URL).replace(/\/$/, "");
  const userAgent = `porkbun-mcp/${process.env.npm_package_version ?? "0.1.0"}`;

  // Credentials are intentionally optional here: the documentation tools
  // (search_docs / read_doc / list_doc_topics) work with no setup, so the
  // server must start without keys. Tools that hit the authenticated API
  // enforce credentials at call time (see call()).
  return { apiKey, secretApiKey, baseUrl, docsBaseUrl, userAgent };
}

/**
 * Fetch a public documentation resource (Markdown / plain text) from the
 * Porkbun website host — e.g. `/llms`, `/llms/dns`, `/llms-full.txt`. Docs are
 * unauthenticated and live at the site root (not under the API base), so no
 * credentials are sent. Returns the raw text.
 */
export async function fetchDoc(config: PorkbunConfig, path: string): Promise<string> {
  const url = `${config.docsBaseUrl}${path.startsWith("/") ? path : `/${path}`}`;
  const hit = docCache.get(url);
  if (hit && hit.until > Date.now()) return hit.text;
  const running = docInFlight.get(url);
  if (running) return running;
  // Not tied to one caller's signal: the download is shared.
  const job = (async () => {
    const { res, text } = await boundedFetch(url, {
      method: "GET",
      redirect: "follow",   // public pages, no credentials sent
      headers: { "User-Agent": config.userAgent, Accept: "text/markdown, text/plain, */*" },
    }, LIMITS.docs);
    if (!res.ok) {
      throw new Error(`Porkbun docs request failed (HTTP ${res.status}) for ${url}`);
    }
    if (docCache.size >= DOC_CACHE_MAX) docCache.clear();
    docCache.set(url, { until: Date.now() + DOC_CACHE_MS, text });
    return text;
  })();
  docInFlight.set(url, job);
  try {
    return await job;
  } finally {
    docInFlight.delete(url);
  }
}

/**
 * POST an UNAUTHENTICATED v3 endpoint (no credentials attached) — used for
 * agentic onboarding like minting a sandbox key via /apikey/request.
 */
export async function callPublic<T = unknown>(config: PorkbunConfig, path: string, body: Record<string, unknown> = {}): Promise<T> {
  assertPlainPath(path);
  const url = `${config.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
  const headers: Record<string, string> = { "User-Agent": config.userAgent, Accept: "application/json", "Content-Type": "application/json" };
  if (config.callerId) headers["X-Porkbun-Connector-Caller"] = config.callerId;
  const { res, text } = await boundedFetch(url, { method: "POST", headers, body: JSON.stringify(body) }, { ...LIMITS.publicApi, signal: config.signal });
  try {
    return (text ? JSON.parse(text) : {}) as T;
  } catch {
    throw new Error(`Porkbun API returned non-JSON response (HTTP ${res.status}): ${text.slice(0, 300)}`);
  }
}

export interface CallOptions {
  /** HTTP method. Defaults to POST (most v3 endpoints). */
  method?: "GET" | "POST";
  /** Request body merged with auth credentials. Auth fields are always added. */
  body?: Record<string, unknown>;
  /** When true, generates an Idempotency-Key for safe retries on writes. */
  idempotent?: boolean;
  /** A fixed Idempotency-Key, so a paid repeat of a purchase reuses the first call's key. */
  idempotencyKey?: string;
  /** Extra request headers (e.g. PAYMENT-SIGNATURE). */
  headers?: Record<string, string>;
  /**
   * Return an HTTP 402 PAYMENT_REQUIRED as a value instead of throwing, so a
   * purchase paid in USDC can sign the terms and repeat.
   */
  allowPaymentRequired?: boolean;
}

/** An HTTP 402 from a purchase sent with payWith "usdc": the terms to pay. */
export interface PaymentRequired {
  paymentRequired: true;
  /** The PAYMENT-REQUIRED header (base64 x402 terms), or null if absent. */
  header: string | null;
  data: { code?: string; message?: string; amount_cents?: number; checkoutId?: string; x402Url?: string; payUrl?: string; expiresAt?: string };
}

/**
 * Call a Porkbun v3 API endpoint. The path is relative to the base URL and
 * should start with a slash (e.g. `/domain/listAll`). Auth is injected
 * automatically: header-based for GET, body-based for POST.
 */
/** An API error response, with its stable code and (for rate limits) seconds until the window resets. */
export class PorkbunApiError extends Error {
  constructor(message: string, readonly code?: string, readonly ttlRemaining?: number) {
    super(message);
    this.name = "PorkbunApiError";
  }
}

export async function call<T = unknown>(
  config: PorkbunConfig,
  path: string,
  opts: CallOptions = {}
): Promise<T> {
  return (await callWithPayment<T>(config, path, opts)) as T;
}

export async function callWithPayment<T = unknown>(
  config: PorkbunConfig,
  path: string,
  opts: CallOptions = {}
): Promise<T | PaymentRequired> {
  // Authenticated endpoints require credentials; the documentation tools don't
  // go through here. Fail with a clear, actionable message rather than a 401.
  if (!config.bearerToken && (!config.apiKey || !config.secretApiKey)) {
    throw new Error(
      "This tool needs Porkbun API credentials. Set PORKBUN_API_KEY and PORKBUN_SECRET_API_KEY. " +
        "To get a key without leaving this conversation, call request_api_key (the user approves it in " +
        "their browser, optionally with limited permissions), then retrieve_api_key, then restart this " +
        "server with the new key; or create one at https://porkbun.com/account/api. For a test key with " +
        "fake credit, call create_sandbox_key. These, and the documentation tools (search_docs, read_doc, " +
        "list_doc_topics), work without credentials."
    );
  }

  const method = opts.method ?? "POST";
  assertPlainPath(path);
  const url = `${config.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;

  const headers: Record<string, string> = {
    "User-Agent": config.userAgent,
    Accept: "application/json",
  };

  let body: string | undefined;

  if (config.bearerToken) {
    // Hosted connector: the token IS the credential. Nothing goes in the body —
    // the API only honours header auth when the body carries no key or token.
    headers["Authorization"] = `Bearer ${config.bearerToken}`;
  }

  if (method === "GET") {
    if (!config.bearerToken) {
      headers["X-API-Key"] = config.apiKey;
      headers["X-Secret-API-Key"] = config.secretApiKey;
    }
  } else {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(
      config.bearerToken
        ? { ...(opts.body ?? {}) }
        : { ...(opts.body ?? {}), apikey: config.apiKey, secretapikey: config.secretApiKey }
    );
    if (opts.idempotencyKey) {
      headers["Idempotency-Key"] = opts.idempotencyKey;
    } else if (opts.idempotent) {
      headers["Idempotency-Key"] = randomUUID();
    }
  }
  if (config.viaConnector) headers["X-Porkbun-Connector"] = "1";
  Object.assign(headers, opts.headers ?? {});

  const { res, text } = await boundedFetch(url, { method, headers, body }, { ...LIMITS.api, maxBytes: Math.min(LIMITS.api.maxBytes, config.maxApiBytes ?? LIMITS.api.maxBytes), signal: config.signal });

  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(
      `Porkbun API returned non-JSON response (HTTP ${res.status}): ${text.slice(0, 300)}`
    );
  }

  const data = parsed as {
    status?: string;
    message?: string;
    code?: string;
    ttlRemaining?: number;
    next_action?: { type?: string; hint?: string; url?: string };
  };

  if (opts.allowPaymentRequired && res.status === 402 && data.code === "PAYMENT_REQUIRED") {
    return { paymentRequired: true, header: res.headers.get("payment-required"), data: parsed as PaymentRequired["data"] };
  }

  if (!res.ok || data.status === "ERROR") {
    const code = data.code ? ` [${data.code}]` : "";
    const msg = data.message ?? `HTTP ${res.status}`;
    // Surface the API's machine remediation hint so the agent can self-correct.
    const na = data.next_action?.hint
      ? ` — next: ${data.next_action.hint}${data.next_action.url ? ` (${data.next_action.url})` : ""}`
      : "";
    throw new PorkbunApiError(`Porkbun API error${code}: ${msg}${na}`, data.code, typeof data.ttlRemaining === "number" ? data.ttlRemaining : undefined);
  }

  return parsed as T;
}
