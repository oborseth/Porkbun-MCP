#!/usr/bin/env node
/**
 * Hosted MCP connector: https://mcp.porkbun.com/mcp
 *
 * The remote endpoint ChatGPT and Claude connect to. Porkbun's authorization
 * server (porkbun.com/oauth2/*) issues the tokens; this is the resource server
 * that accepts them.
 *
 * Stateless by design: every POST /mcp builds a fresh MCP server bound to that
 * request's bearer token and throws it away afterwards. Nothing about a user is
 * held in memory between requests, so any number of these can run behind a load
 * balancer, and a restart drops nobody's session.
 *
 * The one thing that has to be right here is the 401. Both platforms discover
 * the authorization server from the WWW-Authenticate header on a 401, and both
 * refresh an expired token ONLY on a 401 — Claude does not honour the header on
 * a 200, and a tool error does not trigger a refresh. So the token is checked
 * before any MCP traffic is handled, rather than left for the API to reject
 * inside a tool call, which would surface as an error message instead of a
 * silent refresh.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { loadConfig, type PorkbunConfig } from "./api.js";
import { buildServer, SERVER_VERSION, MAX_ISSUE_TEXT, type BuildOptions } from "./server.js";
import { PROFILES, describeFor, redact, type Profile } from "./profiles.js";

// Reach the API over IPv4 only. Every connector call leaves from this instance,
// and the API exempts exactly one address from its per-IP rate limits: the
// instance's Elastic IP. api.porkbun.com also has AAAA records and the instance
// has an IPv6 address, so by default Node connects over IPv6, the exemption never
// matches, and all ChatGPT and Claude users share one 2 req/s bucket (seen as
// nginx 503s inside tool calls). ipv4first puts the A record first, and turning
// off family autoselection (happy eyeballs) stops a slow v4 attempt from
// quietly falling back to v6.
dns.setDefaultResultOrder("ipv4first");
net.setDefaultAutoSelectFamily(false);

// `--port=N` on the command line wins over PORT, so a second process on the same box can share the
// environment file and differ only in its unit's ExecStart (deploy/deploy.sh, SECOND_PORT).
const portArg = process.argv.find((a) => a.startsWith("--port="));
const PORT = Number((portArg && portArg.slice(7)) || process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";
const PUBLIC_URL = (process.env.MCP_PUBLIC_URL || "https://mcp.porkbun.com").replace(/\/$/, "");
const ISSUER = (process.env.OAUTH_ISSUER || "https://porkbun.com").replace(/\/$/, "");
const PRM_BASE = `${PUBLIC_URL}/.well-known/oauth-protected-resource`;
// /mcp keeps the bare metadata URL it has always advertised; the other paths use
// the RFC 9728 form with the resource path appended.
const prmUrlFor = (p: Profile) => (p.path === "/mcp" ? PRM_BASE : `${PRM_BASE}${p.path}`);
const SCOPES = ["api", "offline_access"];
const MAX_BODY = 1024 * 1024;
const TOKEN_CACHE_MS = 30_000;

// ── Limits ───────────────────────────────────────────────────────────────────
//
// This is ONE Node process serving every ChatGPT and Claude user, so anything one
// caller can make it build, hold or wait for is taken from everyone else. Up to
// 2026-12-29 the limits were added one input at a time (a body size, a batch
// size, the length of two arguments) and each was followed by a report of the
// next input. The limits below are on the request as a whole instead, so they
// hold for every tool and argument, present and future:
//
//   - a request carries ONE call (ONE_CALL below);
//   - its body is small in SHAPE as well as in bytes (shapeProblem);
//   - what a refused or answered call can send back is bounded (server.ts);
//   - a caller, and all callers together, can only have so many requests open;
//   - everything asked of Porkbun on a caller's behalf has a time limit, a size
//     limit, and stops when the caller goes away (api.ts boundedFetch).
const num = (name: string, dflt: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
};
/** Messages in one POST. The MCP spec dropped batching in 2025-06-18; older clients may still send a few. */
const MAX_BATCH = 5;
/** Without credentials the only thing answered is tools/list: a body that small is all it needs. */
const MAX_ANON_BODY = 8 * 1024;
/** Body shape: values in total, items in any one list, keys in any one object, nesting. */
const MAX_NODES = 10_000;
const MAX_ARRAY = 1_000;
const MAX_KEYS = 1_000;
const MAX_DEPTH = 32;
/**
 * Characters in one text value. The limits above count values; this one bounds each of them,
 * because work on a single long text (parsing it as a URL, matching it against a pattern) can
 * hold the one thread for a minute (bug bounty HS 3557815345). Only the arguments listed in
 * LONG_TEXT carry files or page content and may be longer, up to the body limit.
 */
const MAX_TEXT = num("MCP_MAX_TEXT_CHARS", 32_768);
const LONG_TEXT: Record<string, string[]> = {
  deploy_site: ["text", "content"],
  wordpress_request: ["body"],
  wordpress_upload_media: ["data"],
  update_link_in_bio_profile: ["avatar"],
};
/** Characters of text one tool result may carry. The full API reference is about 0.6 MB. */
const MAX_RESULT_CHARS = num("MCP_MAX_RESULT_CHARS", 1_500_000);
/** Requests being worked on at once: all callers, and one caller. Above that: 429. */
const MAX_INFLIGHT = num("MCP_MAX_INFLIGHT", 48);
const MAX_INFLIGHT_PER_CALLER = num("MCP_MAX_INFLIGHT_PER_CALLER", 8);
/**
 * MAX_INFLIGHT counts only requests this server is WORKING on: body received and checked, answer
 * not yet written. Up to 2026-12-30 a request counted from the moment its credential passed, so
 * one that sent its headers and then no body held a place for as long as Node let it wait (30 to
 * 60 seconds), and 48 such connections spread over a few free keys had every other caller refused
 * as "busy" for about 230 bytes each. Waiting on the client, to send its body or to read its
 * answer, is now limited only per caller and per address, and for a short time:
 *   - requests open from one address, whatever credentials they carry (half the total by default,
 *     so no single address can use up the server on its own);
 *   - everything open at once, as a ceiling on memory;
 *   - time to send the body, and time to take the answer once it is written.
 */
const MAX_INFLIGHT_PER_ADDRESS = num("MCP_MAX_INFLIGHT_PER_ADDRESS", Math.max(MAX_INFLIGHT_PER_CALLER, Math.floor(MAX_INFLIGHT / 2)));
const MAX_OPEN = num("MCP_MAX_OPEN", MAX_INFLIGHT * 8);
const BODY_MS = num("MCP_BODY_MS", 10_000);
const FLUSH_MS = num("MCP_FLUSH_MS", 30_000);
/** Credential checks (/ping) running at once. */
const MAX_VALIDATING = 16;
/**
 * Requests a minute from one address with NO credential. These cost almost nothing (a 401, or the
 * tool list from memory) and real clients send a lot of them: assistants probe before signing in, and
 * many users share one address (cloud clients, an office). So the limit is only against a flood.
 */
const MAX_UNAUTH_PER_MIN = num("MCP_MAX_UNAUTH_PER_MIN", 600);
/**
 * Credentials a minute from one address that the API was ASKED about and refused. Each is a request
 * to the API, so this is the one that matters. Repeats of a refused credential are answered from
 * memory and do not count, so one client looping on an expired token never spends it. When it is
 * spent, only credentials this server has not seen work in the last hour have to wait: signed-in
 * users behind the same address carry on.
 */
const MAX_REFUSED_PER_MIN = num("MCP_MAX_REFUSED_PER_MIN", 30);
const GOOD_RECENTLY_MS = 3_600_000;
/** How long a credential that failed validation is refused without asking again. */
const BAD_CREDENTIAL_MS = 60_000;
/**
 * request_api_key and retrieve_api_key call endpoints the API limits per address,
 * and every hosted user shares this server's address: per hour, per caller, here
 * (the API also counts them per caller from the X-Porkbun-Connector-Caller header).
 */
const KEY_TOOL_LIMITS: Record<string, number> = { request_api_key: 5, retrieve_api_key: 40 };
/** A socket with nothing sent or received for this long is closed. Longest tool calls are about two minutes. */
const SOCKET_IDLE_MS = 150_000;
// OpenAI's app-directory domain verification: the portal issues a token that
// must be served, alone and verbatim, at /.well-known/openai-apps-challenge on
// the MCP host. Kept in the env file so a new token is a config change plus a
// restart, not a code change.
const OPENAI_APPS_CHALLENGE = (process.env.OPENAI_APPS_CHALLENGE || "").trim();

// Which tools each URL path offers (full set, or minus what a directory listing
// forbids) lives in profiles.ts. Every path shares the same OAuth server, tokens
// and API; only the tool list differs.
const PROFILE_BY_PATH = new Map<string, Profile>(PROFILES.map((p) => [p.path, p]));

// Which build this is, for /health: the version is not bumped for hosted-only changes, so it could
// not tell one deploy from the next. The deploy checks out a commit (detached HEAD), so .git/HEAD
// holds its hash; anything else, or no checkout at all, reports "unknown".
const BUILD = (() => {
  try {
    let head = readFileSync(new URL("../.git/HEAD", import.meta.url), "utf8").trim();
    const ref = /^ref: (refs\/[A-Za-z0-9._\/-]+)$/.exec(head);
    if (ref && !ref[1].includes("..")) head = readFileSync(new URL(`../.git/${ref[1]}`, import.meta.url), "utf8").trim();
    return /^[0-9a-f]{40}$/.test(head) ? head.slice(0, 7) : "unknown";
  } catch {
    return "unknown";
  }
})();

// One API answer: nothing over MAX_RESULT_CHARS is passed on anyway, and each answer in work is held
// several times over (bytes, text, parsed, printed), for up to MAX_INFLIGHT callers at once.
const MAX_API_BYTES = num("MCP_MAX_API_BYTES", 6 * 1024 * 1024);
const baseConfig: PorkbunConfig = { ...loadConfig(), apiKey: "", secretApiKey: "", maxApiBytes: MAX_API_BYTES };

// ── Token validation ─────────────────────────────────────────────────────────

// token -> time the positive answer stops being trusted. Kept short so a
// revoked or expired token is refused at the MCP layer (with a proper 401)
// within seconds rather than only failing inside a tool call.
const tokenCache = new Map<string, { until: number; conn: string | null }>();

// Validates the token and returns the connection's anonymous id (from /ping's
// connectionId: a keyed hash of the connection's API key, stable across token
// refreshes), or null when the token is not valid. Throws when the API cannot
// be reached.
async function tokenIsValid(token: string): Promise<{ ok: boolean; conn: string | null }> {
  const cached = tokenCache.get(token);
  if (cached && cached.until > Date.now()) return { ok: true, conn: cached.conn };
  const id = credentialId(token);
  if (knownBad(id)) return { ok: false, conn: null };
  if (validating >= MAX_VALIDATING) throw new Error("busy");

  validating++;
  try {
    // /ping authenticates the bearer the same way every endpoint does, so a
    // token that passes here is one the tools will accept.
    const res = await fetch(`${baseConfig.baseUrl}/ping`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": `${baseConfig.userAgent} (hosted)`,
      },
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    const data = (await res.json().catch(() => ({}))) as { status?: string; credentialsValid?: boolean; connectionId?: string };
    const ok = res.ok && data.status === "SUCCESS" && data.credentialsValid !== false;
    const conn = typeof data.connectionId === "string" && /^[a-f0-9]{8,64}$/.test(data.connectionId) ? data.connectionId : null;

    if (ok) {
      tokenCache.set(token, { until: Date.now() + TOKEN_CACHE_MS, conn });
      if (tokenCache.size > 50_000) tokenCache.clear();
    } else {
      tokenCache.delete(token);
      // Only a clear "no" is remembered. A 5xx or a throttled answer says nothing about the token.
      if (res.status === 401 || res.status === 403 || data.credentialsValid === false) rememberBad(id);
    }

    return { ok, conn };
  } catch {
    // Cannot reach the API: do not tell the client its token is bad (that
    // would make it throw the token away and re-prompt the user). A 503 lets it
    // retry with the same token.
    throw new Error("upstream");
  } finally {
    validating--;
  }
}

// A credential the API just refused is refused here for a minute without asking
// again. Before, every request with a well-formed but made-up token or key pair
// cost one /ping from this server's address, which the API exempts from its
// per-address limits: free requests to the API for anyone, with no credential.
// Keyed by hash, so no secret is a map key; bounded.
const badCredentials = new Map<string, number>();
let validating = 0;
const credentialId = (secret: string) => createHash("sha256").update(secret).digest("hex");
function knownBad(id: string): boolean {
  const until = badCredentials.get(id);
  if (!until) return false;
  if (until > Date.now()) return true;
  badCredentials.delete(id);
  return false;
}
function rememberBad(id: string) {
  if (badCredentials.size >= 20_000) badCredentials.clear();
  badCredentials.set(id, Date.now() + BAD_CREDENTIAL_MS);
}

// ── API key pairs ────────────────────────────────────────────────────────────
// For agent platforms that cannot complete OAuth but can send a fixed header:
// the customer's own key pair, as X-API-Key + X-Secret-API-Key or
// `Authorization: Bearer pk1_…:sk1_…`. The key's own limits (permissions, allowed
// domains, spend caps) apply exactly as on the REST API. Validated with /ping like
// a token; cached under a hash so the secret is never a map key.
const keyCache = new Map<string, { until: number; conn: string | null }>();

type KeyPair = { apiKey: string; secretApiKey: string };

function keyPairFrom(req: http.IncomingMessage, bearer: string | null): KeyPair | null {
  const h = (n: string) => {
    const v = req.headers[n];
    return typeof v === "string" ? v.trim() : "";
  };
  let apiKey = h("x-api-key");
  let secretApiKey = h("x-secret-api-key");
  if ((!apiKey || !secretApiKey) && bearer) {
    const m = /^(pk1_[A-Za-z0-9_]+):(sk1_[A-Za-z0-9_]+)$/.exec(bearer);
    if (m) [apiKey, secretApiKey] = [m[1], m[2]];
  }
  if (!/^pk1_[A-Za-z0-9_]{8,200}$/.test(apiKey) || !/^sk1_[A-Za-z0-9_]{8,200}$/.test(secretApiKey)) return null;
  return { apiKey, secretApiKey };
}

async function keyPairIsValid(k: KeyPair): Promise<{ ok: boolean; conn: string | null }> {
  const id = credentialId(k.apiKey + "\n" + k.secretApiKey);
  const cached = keyCache.get(id);
  if (cached && cached.until > Date.now()) return { ok: true, conn: cached.conn };
  if (knownBad(id)) return { ok: false, conn: null };
  if (validating >= MAX_VALIDATING) throw new Error("busy");
  validating++;
  try {
    const res = await fetch(`${baseConfig.baseUrl}/ping`, {
      method: "POST",
      headers: {
        "X-API-Key": k.apiKey,
        "X-Secret-API-Key": k.secretApiKey,
        "X-Porkbun-Connector": "1",
        "Content-Type": "application/json",
        "User-Agent": `${baseConfig.userAgent} (hosted)`,
      },
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    const data = (await res.json().catch(() => ({}))) as { status?: string; credentialsValid?: boolean; connectionId?: string };
    const ok = res.ok && data.status === "SUCCESS" && data.credentialsValid !== false;
    const conn = typeof data.connectionId === "string" && /^[a-f0-9]{8,64}$/.test(data.connectionId) ? data.connectionId : null;
    if (ok) {
      keyCache.set(id, { until: Date.now() + TOKEN_CACHE_MS, conn });
      if (keyCache.size > 50_000) keyCache.clear();
    } else {
      keyCache.delete(id);
      if (res.status === 401 || res.status === 403 || data.credentialsValid === false) rememberBad(id);
    }
    return { ok, conn };
  } catch {
    throw new Error("upstream");
  } finally {
    validating--;
  }
}

// ── HTTP plumbing ────────────────────────────────────────────────────────────

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(payload);
}

function sendToolList(res: http.ServerResponse, profile: Profile, id: string | number, wrap: boolean) {
  const one = `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${toolListJson.get(profile.path)}}`;
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(wrap ? `[${one}]` : one);
}

function unauthorized(res: http.ServerResponse, invalidToken: boolean, profile: Profile) {
  const params = [`resource_metadata="${prmUrlFor(profile)}"`, `scope="${SCOPES.join(" ")}"`];
  if (invalidToken) params.unshift(`error="invalid_token"`);

  // The header drives OAuth discovery and must stay exactly as it is. The BODY
  // is for whoever is reading the response by hand, and it previously said only
  // "unauthorized" -- leaving a caller with no hint that this server also takes
  // an ordinary API key pair, which is the quickest way in for anything that is
  // not an OAuth client. That fact lived only in the REST docs.
  send(res, 401, {
    error: invalidToken ? "invalid_token" : "unauthorized",
    error_description: invalidToken
      ? "The access token is expired or has been revoked. Refresh it, or reconnect."
      : "No credentials. Either complete OAuth (the WWW-Authenticate header points at the authorization server), or send a Porkbun API key pair as X-API-Key and X-Secret-API-Key headers, or Authorization: Bearer pk1_...:sk1_... as a single value. Keys are created at https://porkbun.com/account/api",
    docs: "https://porkbun.com/llms/guides/connect-chatgpt-or-claude",
  }, {
    "WWW-Authenticate": `Bearer ${params.join(", ")}`,
  });
}

function bearerFrom(req: http.IncomingMessage): string | null {
  const h = req.headers["authorization"];
  if (!h || Array.isArray(h)) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m ? m[1] : null;
}

function readJson(req: http.IncomingMessage, max = MAX_BODY, deadlineMs = 0): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // The whole body within the deadline, or "body_timeout": the caller answers 408 and drops the connection.
    const timer = deadlineMs > 0 ? setTimeout(() => reject(new Error("body_timeout")), deadlineMs) : null;
    const done = () => { if (timer) clearTimeout(timer); };
    req.once("end", done).once("error", done).once("close", done);
    // A body that says up front it is too long is refused before any of it is read.
    const declared = Number(req.headers["content-length"] ?? "");
    if (Number.isFinite(declared) && declared > max) {
      reject(new Error("too_large"));
      req.resume();
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Error("too_large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined);
      } catch {
        reject(new Error("bad_json"));
      }
    });
    req.on("error", reject);
  });
}

// RFC 9728. `resource` must match the URL the user enters EXACTLY, path
// included — Claude compares them. So each path has its own document.
const protectedResourceMetadata = (p: Profile) => ({
  resource: `${PUBLIC_URL}${p.path}`,
  authorization_servers: [ISSUER],
  scopes_supported: SCOPES,
  bearer_methods_supported: ["header"],
  resource_name: "Porkbun",
  resource_documentation: "https://porkbun.com/mcp",
});

// ── Usage events ─────────────────────────────────────────────────────────────
//
// One "mcp_event {json}" line per request on a profile path, after the plain
// request line, for usage stats: which JSON-RPC methods, which tools and how
// they ended, which client, and an anonymous connection id. Never the token,
// tool arguments or tool results: only method and tool names, outcomes, error
// codes and short error messages from the transport.

interface UsageEvent {
  path: string;
  methods: string[];
  tools: { name: string; outcome?: string }[];
  client?: { name?: string; version?: string };
  ua: string;
  proto?: string;
  conn?: string | null;
  /** oauth (connector token) or api_key (the customer's own key pair). */
  auth?: string;
  reason?: string;
  errors?: { code?: number; message?: string }[];
  /** Key NAMES (never values) of params._meta on a server/discover request: shows what a 2026-07-28 client sends. */
  metaKeys?: string[];
}

// Coarse family from the User-Agent; the raw string is not logged.
function uaFamily(ua: string): string {
  const u = ua.toLowerCase();
  if (/codex/.test(u)) return "codex";
  if (/openai|chatgpt/.test(u)) return "chatgpt";
  if (/claude|anthropic/.test(u)) return "claude";
  if (/cursor/.test(u)) return "cursor";
  if (/vscode|copilot|visual studio code/.test(u)) return "vscode";
  if (/cline/.test(u)) return "cline";
  if (/windsurf|codeium/.test(u)) return "windsurf";
  if (/python|httpx|aiohttp/.test(u)) return "python";
  if (/node|undici|axios|mcp-remote/.test(u)) return "node";
  if (/curl|wget/.test(u)) return "cli";
  return ua ? "other" : "none";
}

const str = (v: unknown, max = 80) => (typeof v === "string" ? v.slice(0, max) : undefined);

// What the request asked for. Reads only method names, the tool name and
// initialize's clientInfo, never params beyond that.
function describeRequest(body: unknown, ev: UsageEvent) {
  const msgs = Array.isArray(body) ? body : body ? [body] : [];
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue;
    const msg = m as { method?: unknown; params?: Record<string, unknown> };
    const method = str(msg.method, 60);
    if (!method) continue;
    ev.methods.push(method);
    if (method === "tools/call") ev.tools.push({ name: str(msg.params?.name, 64) ?? "?" });
    // Who is calling. The 2025 protocol says so once, in initialize. The 2026-07-28 protocol has no
    // initialize: each request may carry the client's name in params._meta instead, and that is the
    // only place a server/discover probe says who sent it. We answer those probes with "unsupported
    // version" and the client falls back; without the name, a probe with no fallback after it could
    // not be traced to a client (2026-12-29). Name and version only, never anything else from _meta.
    const meta = (msg.params as { _meta?: Record<string, unknown> } | undefined)?._meta;
    const metaInfo = meta && typeof meta === "object" ? (meta["io.modelcontextprotocol/clientInfo"] ?? meta["clientInfo"]) : undefined;
    const ci = (method === "initialize" ? msg.params?.clientInfo : metaInfo) as Record<string, unknown> | undefined;
    if (method === "server/discover" && meta && typeof meta === "object") ev.metaKeys = Object.keys(meta).slice(0, 12).map((k) => k.slice(0, 80));
    if (method === "initialize" || (ci && typeof ci === "object")) {
      if (ci && typeof ci === "object") {
        ev.client = { name: str(ci.name, 60), version: str(ci.version, 40) };
        // A client that names itself is a better guide than a bare User-Agent.
        if (ev.ua === "other" || ev.ua === "none" || ev.ua === "node") {
          const fam = uaFamily(String(ci.name ?? ""));
          if (fam !== "other" && fam !== "none") ev.ua = fam;
        }
      }
    }
  }
}

// How it ended, from the JSON response: per tools/call whether the result was
// an error, and any JSON-RPC error codes. Responses come back in request order
// for a batch; tools/call results are matched to tool names in that order.
// Error messages are kept only for transport rejections (HTTP 4xx), which
// describe the request's shape. A JSON-RPC error inside a 200 can be a
// validation error (-32602) that quotes part of a tool argument, so only its
// code is kept.
function describeResponse(raw: string, ev: UsageEvent, keepMessages: boolean) {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return;
  }
  const msgs = Array.isArray(body) ? body : [body];
  let toolIdx = 0;
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue;
    const msg = m as { result?: { isError?: boolean; content?: unknown }; error?: { code?: number; message?: string } };
    if (msg.error) {
      (ev.errors ??= []).push(keepMessages ? { code: msg.error.code, message: str(msg.error.message, 160) } : { code: msg.error.code });
      if (ev.tools[toolIdx] && !ev.tools[toolIdx].outcome) ev.tools[toolIdx++].outcome = `rpc_error:${msg.error.code ?? "?"}`;
    } else if (msg.result && "content" in msg.result && ev.tools[toolIdx]) {
      ev.tools[toolIdx++].outcome = msg.result.isError ? "isError" : "ok";
    }
  }
}

// ── Request guards ───────────────────────────────────────────────────────────

/**
 * Is the parsed body small in shape? Returns what is wrong, or null.
 *
 * Bytes alone do not bound the work a body causes: a megabyte holds half a
 * million list items, each of which is validated on its own (zod checks every
 * item even past a `.max()`) and can each produce an error. So before anything
 * else looks at the body, its values are counted. One loop with its own stack:
 * JSON.parse accepts nesting far deeper than a recursive walk could follow.
 */
function shapeProblem(body: unknown): string | null {
  const stack: { v: unknown; d: number }[] = [{ v: body, d: 0 }];
  let nodes = 0;
  while (stack.length) {
    const { v, d } = stack.pop()!;
    if (++nodes > MAX_NODES) return `more than ${MAX_NODES} values`;
    if (v === null || typeof v !== "object") continue;
    if (d >= MAX_DEPTH) return `nested more than ${MAX_DEPTH} levels`;
    if (Array.isArray(v)) {
      if (v.length > MAX_ARRAY) return `a list of more than ${MAX_ARRAY} items`;
      for (let i = 0; i < v.length; i++) stack.push({ v: v[i], d: d + 1 });
    } else {
      let keys = 0;
      for (const k in v as Record<string, unknown>) {
        if (++keys > MAX_KEYS) return `an object with more than ${MAX_KEYS} keys`;
        if (k.length > 256) return "a key longer than 256 characters";
        stack.push({ v: (v as Record<string, unknown>)[k], d: d + 1 });
      }
    }
  }
  return null;
}

/** Null when no text value is over MAX_TEXT. Run after shapeProblem, which bounds the walk. */
function textProblem(msgs: unknown[]): string | null {
  for (const m of msgs) {
    const p = (m as RpcMessage | null)?.params;
    const tool = (m as RpcMessage | null)?.method === "tools/call" && typeof p?.name === "string" && Object.hasOwn(LONG_TEXT, p.name) ? LONG_TEXT[p.name] : null;
    const stack: unknown[] = [m];
    while (stack.length) {
      const v = stack.pop();
      if (typeof v === "string") { if (v.length > MAX_TEXT) return `a text value of ${v.length} characters (the limit is ${MAX_TEXT})`; continue; }
      if (v === null || typeof v !== "object") continue;
      if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) stack.push(v[i]); continue; }
      // The long-text allowance is by argument name, inside this tool's arguments only.
      const args = tool && v === p ? (p as { arguments?: unknown }).arguments : undefined;
      for (const k in v as Record<string, unknown>) {
        const child = (v as Record<string, unknown>)[k];
        if (args !== undefined && child === args) { pushArgs(args, tool!, stack); continue; }
        stack.push(child);
      }
    }
  }
  return null;
}
function pushArgs(v: unknown, long: string[], stack: unknown[]): void {
  const walk: unknown[] = [v];
  while (walk.length) {
    const x = walk.pop();
    if (x === null || typeof x !== "object") { stack.push(x); continue; }
    if (Array.isArray(x)) { for (let i = 0; i < x.length; i++) walk.push(x[i]); continue; }
    for (const k in x as Record<string, unknown>) if (!long.includes(k)) walk.push((x as Record<string, unknown>)[k]);
  }
}

type RpcMessage = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: { name?: unknown } };
const isCall = (m: unknown) => !!m && typeof m === "object" && ((m as RpcMessage).method === "tools/call" || (m as RpcMessage).method === "tools/list");
const validId = (id: unknown): id is string | number => (typeof id === "string" && id.length <= 200) || (typeof id === "number" && Number.isFinite(id));

// The address that reached the load balancer: the ALB appends it as the LAST
// X-Forwarded-For entry (earlier entries are the client's to make up). Without
// a load balancer in front, the socket's own address.
function clientAddress(req: http.IncomingMessage): string {
  const xff = req.headers["x-forwarded-for"];
  const last = (Array.isArray(xff) ? xff[xff.length - 1] : xff ?? "").split(",").pop()?.trim() ?? "";
  return (last || req.socket.remoteAddress || "unknown").slice(0, 64);
}

// Fixed-window counters, bounded. `take` returns false once the window is spent.
class Counters {
  private m = new Map<string, { n: number; until: number }>();
  constructor(private windowMs: number, private maxEntries = 50_000) {}
  take(key: string, limit: number): boolean {
    const now = Date.now();
    let e = this.m.get(key);
    if (!e || e.until <= now) {
      if (this.m.size >= this.maxEntries) this.m.clear();
      e = { n: 0, until: now + this.windowMs };
      this.m.set(key, e);
    }
    if (e.n >= limit) return false;
    e.n++;
    return true;
  }
  spent(key: string, limit: number): boolean {
    const e = this.m.get(key);
    return !!e && e.until > Date.now() && e.n >= limit;
  }
}
const unauthPerMinute = new Counters(60_000);
const refusedPerMinute = new Counters(60_000);
// Credentials (by hash) that passed validation in the last hour. Bounded.
const goodRecently = new Map<string, number>();
function sawGood(id: string) {
  if (goodRecently.size >= 50_000) goodRecently.clear();
  goodRecently.set(id, Date.now() + GOOD_RECENTLY_MS);
}
const wasGoodRecently = (id: string) => (goodRecently.get(id) ?? 0) > Date.now();
const keyToolPerHour = new Counters(3_600_000);

// Requests being worked on: the open responses themselves, each with its caller and start time.
//
// This was two counters (one total, one per caller), put up when a request was admitted and down
// in its "close" handler. A count is only right while every increment meets its decrement, and for
// one path it did not: on 2026-12-30 both processes ended up refusing every signed-in request as
// "busy" for about an hour, with /health still 200 (bug bounty HS 3557957976). Holding the responses
// instead means the number in work is whatever is actually still open: openSlots() drops any
// response that has finished or been destroyed before it counts, so a missed event cannot leave a
// slot taken, whatever the cause.
type Slot = { caller: string; address: string; since: number; working: boolean; endedAt?: number };
const slots = new Map<http.ServerResponse, Slot>();
function openSlots(match?: (slot: Slot, res: http.ServerResponse) => boolean): number {
  let n = 0;
  const now = Date.now();
  for (const [res, slot] of slots) {
    if (res.destroyed || res.writableFinished || res.socket?.destroyed) { slots.delete(res); continue; }
    // An answer that was written but is not being read: the client has FLUSH_MS to take it.
    if (res.writableEnded) {
      slot.endedAt ??= now;
      if (now - slot.endedAt > FLUSH_MS) { res.destroy(); slots.delete(res); continue; }
    }
    if (!match || match(slot, res)) n++;
  }
  return n;
}
/** Requests being worked on: the number MAX_INFLIGHT is about. */
const workingSlots = () => openSlots((slot, res) => slot.working && !res.writableEnded);
// Set by SIGTERM/SIGINT (see the end of this file).
let stopping = false;
let draining = false;
// Requests dropped because the client had gone before a slot was taken, for the minute line below.
let clientGone = 0;

const tooMany = (res: http.ServerResponse, why: string, retryAfter = 2) =>
  send(res, 429, { error: "too_many_requests", error_description: why }, { "Retry-After": String(retryAfter) });

// A tool result that is an error the assistant can read, as the SDK would send it.
const rpcToolError = (id: string | number, text: string, wrap: boolean) => {
  const msg = { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text }] } };
  return wrap ? [msg] : msg;
};

// ── What each path offers, built once ────────────────────────────────────────

const describeMemo = new Map<string, Map<string, string>>();
function buildOptionsFor(profile: Profile): BuildOptions {
  let memo = describeMemo.get(profile.path);
  if (!memo) describeMemo.set(profile.path, (memo = new Map()));
  return {
    exclude: profile.exclude,
    omitParams: profile.omitParams,
    hosted: true,
    // Each description is worked out once per path, not on every request: describeFor
    // builds a regular expression per excluded tool per description.
    describe: (name, description) => {
      let d = memo!.get(name);
      if (d === undefined) memo!.set(name, (d = describeFor(profile, name, description)));
      return d;
    },
    instructions: profile.instructions,
    transformResult: profile.redactKeys?.length
      ? (_name, result) => redact(result, profile.redactKeys!, "[hidden on this connection; see API settings at porkbun.com/account/api]")
      : undefined,
    maxResultChars: MAX_RESULT_CHARS,
  };
}

// tools/list is the same for everyone on a path, about 0.3 MB, and was rebuilt
// from 165 schemas on every request, with or without credentials. It is built
// once at start-up, through the SDK itself so it is exactly what a client would
// have been sent, and answered from memory.
const toolListJson = new Map<string, string>();
async function buildToolLists() {
  for (const profile of PROFILES) {
    const mcp = buildServer(() => ({ ...baseConfig, apiKey: "", secretApiKey: "" }), buildOptionsFor(profile));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "porkbun-mcp-startup", version: SERVER_VERSION });
    await Promise.all([mcp.connect(a), client.connect(b)]);
    const list = await client.listTools();
    if (!Array.isArray(list.tools) || !list.tools.length || list.nextCursor) throw new Error(`tools/list for ${profile.path} did not come back whole`);
    toolListJson.set(profile.path, JSON.stringify({ tools: list.tools }));

    // The bound on validation errors hangs on a method of the SDK that is not public API
    // (server.ts boundValidation). Prove it holds, on this SDK version, before serving.
    if (profile === PROFILES[0]) {
      const probe = list.tools.find((t) => t.name === "check_domains") ?? list.tools[0];
      const r = (await client.callTool({ name: probe.name, arguments: { domains: new Array(MAX_ARRAY).fill(0), junk: 1 } })) as { isError?: boolean; content?: { text?: string }[] };
      const text = r.content?.[0]?.text ?? "";
      if (!r.isError || text.length > MAX_ISSUE_TEXT + 200) throw new Error(`validation errors are not bounded on this SDK version (${text.length} characters from ${probe.name})`);
    }
    await client.close().catch(() => {});
    await mcp.close().catch(() => {});
  }
}

// ── Server ───────────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  // While draining, every answer tells its client the connection is closing. Set here, first thing:
  // a second "request" listener would run after this one had already answered the paths that
  // answer at once (/health, a 401), and setting a header then throws.
  if (draining) res.setHeader("Connection", "close");
  // A request-target Node accepts but WHATWG URL rejects ("//", "http://", "//[::1") used to throw
  // here, outside the try below: an unhandled rejection that exits Node 22, so one request killed
  // the process and ten in a minute stopped systemd restarting it (bug bounty HS 3550424873).
  let url: URL;
  try {
    url = new URL(req.url || "/", PUBLIC_URL);
  } catch {
    return send(res, 400, { error: "bad_request" });
  }
  // Trailing slashes trimmed by hand: /\/+$/ backtracks quadratically on a long run
  // of slashes followed by anything else, and the request path is the caller's
  // (about 16 KB of it fits in a request line: a few hundred ms per request, with
  // no credential needed). Same flaw as docPathForTopic in tools.ts (2026-12-28).
  let pathEnd = url.pathname.length;
  while (pathEnd > 0 && url.pathname.charCodeAt(pathEnd - 1) === 47) pathEnd--;
  const path = url.pathname.slice(0, pathEnd) || "/";

  let ev: UsageEvent | null = null;

  // One line per request, when its answer has been sent, or when the connection closed without one
  // (a client that left: `closed: true`, status 0). The second case used to log nothing at all, so
  // requests that ended that way, the ones behind the slot leak, could not be seen or counted.
  let logged = false;
  const logRequest = (closed: boolean) => {
    if (logged) return;
    logged = true;
    // Never log the token or bodies.
    const ts = new Date().toISOString();
    const ms = Date.now() - started;
    const status = closed ? 0 : res.statusCode;
    console.log(`${ts} ${req.method} ${path} ${closed ? "closed" : status} ${ms}ms`);
    if (ev) console.log(`mcp_event ${JSON.stringify({ t: ts, status, ms, ...ev, ...(closed ? { closed: true } : {}) })}`);
  };
  res.on("finish", () => logRequest(false));
  res.on("close", () => logRequest(true));

  try {
    // Bare form (= /mcp) and the path-suffixed form for every profile: clients probe either.
    if (req.method === "GET" && path.startsWith("/.well-known/oauth-protected-resource")) {
      const suffix = path.slice("/.well-known/oauth-protected-resource".length) || "/mcp";
      const p = PROFILE_BY_PATH.get(suffix);
      if (!p) return send(res, 404, { error: "not_found" });
      return send(res, 200, protectedResourceMetadata(p), { "Cache-Control": "public, max-age=3600" });
    }

    if (req.method === "GET" && path === "/.well-known/openai-apps-challenge") {
      if (!OPENAI_APPS_CHALLENGE) return send(res, 404, "not configured");
      return send(res, 200, OPENAI_APPS_CHALLENGE);
    }

    if (req.method === "GET" && path === "/health") {
      // 503 from the moment a stop is asked for, so the load balancer takes this target out
      // while it is still answering (see the SIGTERM handler).
      // inFlight is reported, never judged here: a process that is full still answers 200, because with
      // every process full the load balancer would otherwise have no target at all. Watch the number.
      // Only to a request that did not come through the load balancer (no X-Forwarded-For: the box
      // itself, or the balancer's own health check). To the internet the number would say how close a
      // process is to refusing requests, which is useful to someone trying to fill it.
      const load = req.headers["x-forwarded-for"] ? {} : { inFlight: workingSlots(), maxInFlight: MAX_INFLIGHT, open: openSlots() };
      if (stopping) return send(res, 503, { ok: false, stopping: true, version: SERVER_VERSION, build: BUILD, ...load });
      return send(res, 200, { ok: true, version: SERVER_VERSION, build: BUILD, ...load });
    }

    const profile = PROFILE_BY_PATH.get(path);
    if (!profile) {
      return send(res, 404, { error: "not_found" });
    }

    ev = {
      path,
      methods: [],
      tools: [],
      ua: uaFamily(String(req.headers["user-agent"] ?? "")),
      proto: str(req.headers["mcp-protocol-version"], 20),
    };

    const token = bearerFrom(req);
    const keys = token && token.startsWith("pbo_at_") ? null : keyPairFrom(req, token);
    const address = clientAddress(req);

    // Catalogue discovery without credentials. A directory reviewer or a tool
    // generator reads names, schemas and annotations before anyone signs in,
    // and the catalogue is public anyway (the npm package, the MCP registry and
    // porkbun.com/llms all carry it). Deliberately narrow: ONLY tools/list, and
    // only when that is the entire request. Everything else -- initialize
    // included -- still answers 401 with WWW-Authenticate, so real clients
    // start the OAuth flow exactly as before. No tool can run on this path: it
    // is answered from the list built at start-up, and no server is built.
    let body: unknown;
    if (!token && !keys) {
      if (!unauthPerMinute.take(address, MAX_UNAUTH_PER_MIN)) {
        ev.reason = "rate_limited_unauthenticated";
        return tooMany(res, "Too many requests without credentials from this address. Try again in a minute.", 30);
      }
      if (req.method === "POST") {
        try {
          body = await readJson(req, MAX_ANON_BODY);
        } catch (e) {
          // Too long to be a tools/list: the answer a client needs is still the 401.
          ev.reason = (e as Error).message === "too_large" ? "no_token" : (e as Error).message;
          if ((e as Error).message === "too_large") return unauthorized(res, false, profile);
          return send(res, 400, { error: (e as Error).message });
        }
        const only = Array.isArray(body) ? (body.length === 1 ? body[0] : null) : body;
        if (only && typeof only === "object" && (only as RpcMessage).method === "tools/list" && validId((only as RpcMessage).id)) {
          ev.auth = "anonymous_list";
          ev.methods.push("tools/list");
          return sendToolList(res, profile, (only as RpcMessage).id as string | number, Array.isArray(body));
        }
      }
      ev.reason = "no_token";
      return unauthorized(res, false, profile);
    }
    if (!keys && token && !token.startsWith("pbo_at_")) {
      unauthPerMinute.take(address, MAX_UNAUTH_PER_MIN);
      return unauthorized(res, true, profile);
    }
    ev.auth = keys ? "api_key" : "oauth";

    const credId = credentialId(keys ? keys.apiKey + "\n" + keys.secretApiKey : token!);
    // Refused a moment ago: the same answer, from memory, and it does not count against the address.
    if (knownBad(credId)) {
      ev.reason = keys ? "invalid_api_key" : "invalid_token";
      return unauthorized(res, true, profile);
    }
    // An address that has just had its share of credentials refused does not get NEW ones checked
    // for a minute: each check is a request to the API. A credential that has worked here in the
    // last hour is not held up by that.
    const cachedGood = keys ? keyCache.get(credId) : tokenCache.get(token!);
    if (!(cachedGood && cachedGood.until > Date.now()) && !wasGoodRecently(credId) && refusedPerMinute.spent(address, MAX_REFUSED_PER_MIN)) {
      ev.reason = "rate_limited_refused_credentials";
      return tooMany(res, "Too many credentials from this address were refused in the last minute. Try again in a minute.", 30);
    }

    let valid: boolean;
    try {
      const check = keys ? await keyPairIsValid(keys) : await tokenIsValid(token!);
      valid = check.ok;
      ev.conn = check.conn;
    } catch (e) {
      ev.reason = (e as Error).message === "busy" ? "validation_busy" : "api_unreachable";
      return send(res, 503, { error: "temporarily_unavailable" }, { "Retry-After": "5" });
    }
    if (!valid) {
      refusedPerMinute.take(address, MAX_REFUSED_PER_MIN);
      ev.reason = keys ? "invalid_api_key" : "invalid_token";
      return unauthorized(res, true, profile);
    }
    sawGood(credId);

    // Stateless: no standalone SSE stream to open (GET) and no session to end
    // (DELETE). Clients handle a 405 here as "not supported".
    if (req.method !== "POST") {
      ev.reason = `method_${req.method}`;
      return send(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
    }

    // Only so many requests are worked on at once, in total and for one caller. The rest
    // are told to come back, which costs nothing here; working on them all is what ran the
    // process out of memory. A slot is held until the response has been taken or dropped.
    const caller = ev.conn ?? credId.slice(0, 32);
    // A client that went away while its credential was being checked gets no slot. "close" has
    // already been emitted for it, so the handler below, which gives the slot back, would never
    // run: each such request kept its slot for good, and 48 of them left every caller with
    // "busy" until a restart (bug bounty HS 3557957976; in the code from 8cfda61). From this
    // check to the handler being registered there is no await, so nothing can close in between.
    if (res.destroyed || req.destroyed || req.socket.destroyed) {
      ev.reason = "client_gone";
      clientGone++;
      return;
    }
    const mine = openSlots((s) => s.caller === caller);
    if (mine >= MAX_INFLIGHT_PER_CALLER) {
      ev.reason = "too_many_open_requests";
      return tooMany(res, `This connection already has ${MAX_INFLIGHT_PER_CALLER} requests open. Wait for one to finish.`);
    }
    if (openSlots((s) => s.address === address) >= MAX_INFLIGHT_PER_ADDRESS) {
      ev.reason = "too_many_from_address";
      return tooMany(res, `This address already has ${MAX_INFLIGHT_PER_ADDRESS} requests open. Wait for one to finish.`);
    }
    if (openSlots() >= MAX_OPEN) {
      ev.reason = "server_busy";
      return tooMany(res, "The connector is busy. Try again in a moment.");
    }
    slots.set(res, { caller, address, since: Date.now(), working: false });
    // Whatever is being done for this request stops when its client goes away.
    const gone = new AbortController();
    res.once("close", () => {
      slots.delete(res);
      if (!res.writableFinished) gone.abort();
    });

    try {
      body = await readJson(req, MAX_BODY, BODY_MS);
    } catch (e) {
      ev.reason = (e as Error).message;
      if (ev.reason === "body_timeout") {
        // The rest of the body may never come: answer, then drop the connection.
        res.once("finish", () => req.socket.destroy());
        return send(res, 408, { error: "request_timeout", error_description: `The request body did not arrive within ${BODY_MS / 1000} seconds.` }, { Connection: "close" });
      }
      return send(res, (e as Error).message === "too_large" ? 413 : 400, { error: (e as Error).message });
    }
    const wrapped = Array.isArray(body);
    const msgs: unknown[] = wrapped ? (body as unknown[]) : body ? [body] : [];
    if (msgs.length > MAX_BATCH) {
      ev.reason = "batch_too_large";
      return send(res, 400, { error: "batch_too_large", max: MAX_BATCH });
    }
    // ONE call per request. A JSON-RPC batch is answered in one response built in memory, so
    // every per-call size is multiplied by the batch: 20 copies of the tool list, 20 copies of
    // the reference, 20 lists of validation errors. No client needs it: the protocol dropped
    // batches in its 2025-06-18 revision, and a client that wants calls in parallel sends them
    // as separate requests.
    const calls = msgs.filter(isCall) as RpcMessage[];
    if (calls.length > 1) {
      ev.reason = "one_call_per_request";
      return send(res, 400, { error: "one_call_per_request", error_description: "Send each tools/call or tools/list in its own request." });
    }
    const call = calls[0];
    // A call must carry an id we accept, and is refused if it does not. The checks further down used
    // to be skipped for an id they could not echo (a string over 200 characters), which let the call
    // through to the SDK without them (bug bounty HS 3557822250). A message with no id at all is a
    // notification: the SDK does not run it.
    if (call && "id" in call && !validId(call.id)) {
      ev.reason = "invalid_id";
      return send(res, 400, { error: "invalid_id", error_description: "The JSON-RPC id must be a number, or a string of at most 200 characters." });
    }
    const shape = shapeProblem(body) ?? textProblem(msgs);
    if (shape) {
      ev.reason = "body_too_complex";
      const text = `The request was refused because it holds ${shape}. Send less in one call: fewer items in a list, or several smaller calls.`;
      if (call?.method === "tools/call" && validId(call.id)) {
        ev.methods.push("tools/call");
        ev.tools.push({ name: str(call.params?.name, 64) ?? "?", outcome: "isError" });
        return send(res, 200, rpcToolError(call.id, text, wrapped));
      }
      return send(res, 400, { error: "body_too_complex", error_description: text });
    }
    describeRequest(body, ev);

    // tools/list from memory, also when notifications ride along in the same POST (they get no answer).
    const othersAreNotifications = msgs.every((m) => m === call || (!!m && typeof m === "object" && !("id" in (m as object))));
    if (call?.method === "tools/list" && validId(call.id) && othersAreNotifications) {
      return sendToolList(res, profile, call.id, wrapped);
    }
    if (call?.method === "tools/call" && typeof call.params?.name === "string" && Object.hasOwn(KEY_TOOL_LIMITS, call.params.name)) {
      const name = call.params.name;
      if (!validId(call.id)) {
        // No id: a notification, which the SDK would not run. Refused outright so that a key tool
        // can never be reached without passing the count below.
        ev.reason = "invalid_id";
        return send(res, 400, { error: "invalid_id", error_description: "This call needs a JSON-RPC id." });
      }
      if (!keyToolPerHour.take(`${caller}:${name}`, KEY_TOOL_LIMITS[name])) {
        ev.reason = "key_tool_limit";
        if (ev.tools[0]) ev.tools[0].outcome = "isError";
        return send(res, 200, rpcToolError(call.id, `${name} can be called ${KEY_TOOL_LIMITS[name]} times an hour on one connection, and this connection has used them. Try again later, or create the key at https://porkbun.com/account/api.`, wrapped));
      }
    }

    // From here the request is work: a server is built and the API is asked. This is the shared limit.
    if (workingSlots() >= MAX_INFLIGHT) {
      ev.reason = "server_busy";
      return tooMany(res, "The connector is busy. Try again in a moment.");
    }
    const slot = slots.get(res);
    if (slot) slot.working = true;

    // Keep a copy of the JSON response (capped) to read tool outcomes, error
    // codes and transport rejections from. Only summarised, never logged.
    const chunks: Buffer[] = [];
    let captured = 0;
    const CAPTURE_MAX = 2 * 1024 * 1024;
    const keep = (c: unknown) => {
      if (c == null || captured > CAPTURE_MAX) return;
      // The SDK writes Uint8Array chunks (web streams), not always Buffers.
      const b = Buffer.isBuffer(c) ? c : c instanceof Uint8Array ? Buffer.from(c.buffer, c.byteOffset, c.byteLength) : Buffer.from(String(c));
      captured += b.length;
      if (captured <= CAPTURE_MAX) chunks.push(b);
    };
    const origWrite = res.write.bind(res) as (...a: unknown[]) => boolean;
    const origEnd = res.end.bind(res) as (...a: unknown[]) => http.ServerResponse;
    (res as unknown as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
      keep(chunk);
      return origWrite(chunk, ...rest);
    };
    (res as unknown as { end: unknown }).end = (chunk?: unknown, ...rest: unknown[]) => {
      if (chunk && typeof chunk !== "function") keep(chunk);
      if (ev && captured > 0 && captured <= CAPTURE_MAX) {
        describeResponse(Buffer.concat(chunks).toString("utf8"), ev, res.statusCode >= 400);
        if (res.statusCode >= 400 && !ev.reason) ev.reason = ev.errors?.[0]?.message ?? "transport_rejected";
      } else if (ev && captured > CAPTURE_MAX) {
        for (const t of ev.tools) t.outcome ??= "unparsed_large";
      }
      return origEnd(chunk, ...rest);
    };

    const mcp = buildServer(() => (keys
      ? { ...baseConfig, apiKey: keys.apiKey, secretApiKey: keys.secretApiKey, viaConnector: true, signal: gone.signal, callerId: caller }
      : { ...baseConfig, bearerToken: token!, signal: gone.signal, callerId: caller }), buildOptionsFor(profile));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });

    res.on("close", () => {
      transport.close().catch(() => {});
      mcp.close().catch(() => {});
    });

    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    console.error(`${new Date().toISOString()} error on ${req.method} ${path}:`, err instanceof Error ? err.message : err);
    if (!res.headersSent) send(res, 500, { error: "server_error" });
  }
});

// Backstop: no single request's error may take the connector down for everyone. Log and keep serving.
process.on("unhandledRejection", (err) => {
  console.error(`${new Date().toISOString()} unhandledRejection:`, err instanceof Error ? err.message : err);
});

// A client that stops sending, or stops reading its answer, does not keep its
// socket (and the request slot and memory behind it) for ever.
server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.timeout = SOCKET_IDLE_MS;
server.keepAliveTimeout = 125_000;
server.maxConnections = 4_000;

// Nothing is served until the tool lists are built and the bound on validation
// errors has been seen to hold: a start-up that fails here exits, and the deploy
// (or the previous version still running elsewhere) shows it at once.
buildToolLists().then(() => {
  server.listen(PORT, HOST, () => {
    console.log(`porkbun-mcp hosted connector on ${HOST}:${PORT} serving ${PROFILES.map((p) => PUBLIC_URL + p.path).join(", ")} (issuer ${ISSUER}, API ${baseConfig.baseUrl})`);
  });
}).catch((err) => {
  console.error(`${new Date().toISOString()} start-up check failed:`, err instanceof Error ? err.message : err);
  process.exit(1);
});

// Once a minute: how many requests are in work, how many callers they belong to, and how long the
// oldest has been open. A leak shows here as a floor that only rises and an oldest age that only
// grows, hours before anybody is refused. `full` counts the minutes this process spent at its limit.
let minutesFull = 0;
setInterval(() => {
  const now = Date.now();
  const open = openSlots();
  const inFlight = workingSlots();
  let oldest = 0;
  const callers = new Set<string>();
  for (const slot of slots.values()) {
    callers.add(slot.caller);
    if (now - slot.since > oldest) oldest = now - slot.since;
  }
  if (inFlight >= MAX_INFLIGHT) minutesFull++;
  console.log(`mcp_stats ${JSON.stringify({ t: new Date(now).toISOString(), inFlight, max: MAX_INFLIGHT, open, callers: callers.size, oldestMs: oldest, clientGone, minutesFull, rssMb: Math.round(process.memoryUsage().rss / 1048576) })}`);
  clientGone = 0;
}, 60_000).unref();

// Stopping: finish what is in work, then leave, within a time limit. server.close() alone waits for
// every keep-alive connection from the load balancer to end, and those do not end by themselves.
//
//  1. /health answers 503 at once, and for STOP_GRACE_MS the process keeps accepting and serving
//     as normal. Set that to the target group's health check interval x unhealthy threshold (plus a
//     second) and the load balancer has stopped sending here before the listener closes, so a
//     restart with a second process running loses no request. 0 (the default) skips this step.
//  2. Stop accepting, tell clients on each remaining response that the connection is closing, drop
//     the connections that are idle, and exit when nothing is in work or after DRAIN_MS.
// STOP_GRACE_MS + DRAIN_MS must stay under the unit's TimeoutStopSec.
const STOP_GRACE_MS = Math.min(num("MCP_STOP_GRACE_MS", 0), 60_000);
const DRAIN_MS = 25_000;
function drainAndExit() {
  draining = true;
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  const started = Date.now();
  const tick = setInterval(() => {
    server.closeIdleConnections();
    if (openSlots() <= 0 || Date.now() - started > DRAIN_MS) {
      clearInterval(tick);
      server.closeAllConnections();
      process.exit(0);
    }
  }, 250);
}
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    console.log(`${new Date().toISOString()} ${sig}: stopping, ${openSlots()} in work, ${STOP_GRACE_MS} ms before the listener closes`);
    if (STOP_GRACE_MS > 0) setTimeout(drainAndExit, STOP_GRACE_MS);
    else drainAndExit();
  });
}
