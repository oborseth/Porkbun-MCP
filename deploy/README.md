# Hosted connector — mcp.porkbun.com

The remote MCP endpoint that ChatGPT and Claude connect to. Same tools as the
npm package, served over Streamable HTTP, authenticated per request with an
OAuth token issued by porkbun.com (`/oauth2/*`; public PKCE clients, or confidential clients
with a secret for platforms that require one), or, for agent platforms that
cannot do OAuth, the customer's own API key pair (`X-API-Key` +
`X-Secret-API-Key`, or `Authorization: Bearer pk1_…:sk1_…`). Stateless: any number of
instances can run behind the ALB, and a restart drops no sessions.

```
ChatGPT / Claude ──HTTPS──> ALB (mcp.porkbun.com) ──:8787──> this instance ──HTTPS──> api.porkbun.com
                                                                          └──────────> porkbun.com (docs)
```

## Instance

Amazon Linux 2023, small ARM (t4g.small is plenty — it mostly waits on the API).
It holds **no secrets**: the repo is public and every request carries the
caller's own token. The instance role needs only `AmazonSSMManagedInstanceCore`
(for Session Manager instead of SSH).

**Security group**

| Direction | Port | From / to |
|---|---|---|
| inbound  | TCP 8787 | the ALB's security group only |
| outbound | TCP 443  | `0.0.0.0/0` (API, docs, dnf, SSM) |

**Networking:** public subnet with an **Elastic IP**. Tool calls reach
`api.porkbun.com` from that address, and it is the one address to exempt from the
API's per-IP rate limits (below). Behind a NAT gateway the source would be the
NAT's IP, and exempting that would exempt everything behind it.

> **IPv4 only, on purpose.** `api.porkbun.com` has AAAA records, and if the
> subnet gives the instance an IPv6 address Node will happily use it, which
> bypasses the EIP and therefore the exemption. `src/http.ts` pins outbound
> connections to IPv4 for exactly this reason. To check which address the API
> sees, call the `ping` tool through the connector: `yourIp` must be the EIP.

**ALB:** HTTPS 443 → target group HTTP 8787 **with protocol version HTTP1**,
health check HTTP on the **traffic port** (8787, not the default 80), path
**`/health`** (not the default `/`, which is a 404 here) → 200,
idle timeout ~120 s (some tool calls wait on slow registry or provisioning work),
deregistration delay ~30 s. No WAF rule may block Anthropic (`160.79.104.0/21`)
or OpenAI's connector ranges — both fetch the discovery documents from there, and
a block fails the connection with no useful error on our side.

> **Target group protocol version must be HTTP1.** With HTTP2 the ALB opens every
> connection with the h2c preface (`PRI * HTTP/2.0`), Node's HTTP/1.1 server
> rejects it at the parser with a 400 *before the app sees it*, and the target fails
> health checks with nothing at all in the journal — it looks exactly like a
> security-group problem, but the TCP handshake is fine. The protocol version
> cannot be changed on an existing target group; create a new one. Clients still
> get HTTP/2 to the ALB; only the ALB→instance hop is HTTP/1.1. (Found the hard way
> on first install, with a packet capture.)

## First install

```bash
sudo dnf install -y git
git clone https://github.com/oborseth/Porkbun-MCP.git /tmp/pb && sudo bash /tmp/pb/deploy/setup.sh
```

`setup.sh` installs Node 22 and git from the Amazon Linux repos, creates the
`porkbun-mcp` service user, clones to `/opt/porkbun-mcp/app`, builds, installs
`/etc/porkbun-mcp.env` from the example and the systemd unit, starts it, and
checks `/health`, the protected-resource metadata and the 401. Safe to re-run.

## Updates

```bash
sudo bash /opt/porkbun-mcp/app/deploy/deploy.sh            # latest main
sudo bash /opt/porkbun-mcp/app/deploy/deploy.sh 3a83903    # a specific commit (or tag)
```

Pulls, builds, restarts, health-checks — and if the new build is not healthy it
rebuilds and restarts the previous commit automatically.

## Operating it

```bash
journalctl -u porkbun-mcp -f      # one line per request; never contains tokens or bodies
journalctl -u porkbun-mcp --since today | grep '^.*mcp_event ' | sed 's/^.*mcp_event //'   # usage events, one JSON object each
systemctl status porkbun-mcp
```

Each request on an MCP path also logs an `mcp_event {json}` line: `path`,
`status`, `ms`, the JSON-RPC `methods`, `tools` (name and `outcome`: `ok`,
`isError`, `rpc_error:<code>`), `client` (from `initialize`'s clientInfo),
`ua` (a coarse family: chatgpt, claude, cursor, vscode, ...; never the raw
string), `proto` (MCP-Protocol-Version), `conn` (an anonymous connection id
that survives token refresh: porkbun.com's `/ping` returns a keyed hash of the
connection's API key), `auth` (`oauth` or `api_key`), and `reason` for rejected
requests (`no_token`, `invalid_token`, `invalid_api_key`, `bad_json`, `too_large`, `method_GET`, or the
transport's error message). Never tokens, keys, tool arguments or results.

The unit is sandboxed (read-only filesystem, no home, no new privileges, 512 MB
memory cap, Node heap capped at 384 MB) and always restarts on failure: it never
gives up, because there is one instance and a unit left in the failed state is
an outage until someone starts it by hand.

## Two processes on one box

Deploy a commit that has this support first, with one process. Then set
`SECOND_PORT=8788` in `/etc/porkbun-mcp.env`, allow that port from the ALB in the
security group, and run `deploy.sh` again: on the same commit it sees the second
process is not running, writes unit `porkbun-mcp-2` and starts it. (`deploy.sh
origin/main --restart` rebuilds and restarts on the same commit at any time.) Then
register the instance a second time in the ALB target group on that port. A
rollback to a commit from before this support removes the second unit.
Both processes share the build, the settings and the egress address. A deploy
restarts them one at a time, so it no longer takes the connector down, and one
process dying leaves the other serving. The limits below are per process.

## Limits (one process serves everyone)

Everything a caller can make this process build, hold or wait for is bounded on
the request as a whole, not per tool, in `src/http.ts` (see "Limits" there),
`src/server.ts` and `src/api.ts`:

- One `tools/call` or `tools/list` per POST, at most 5 messages; without
  credentials only a single `tools/list`, answered from a list built at start-up.
- Body: 1 MiB (8 KB without credentials), and at most 10,000 values, 1,000 items
  in a list, 1,000 keys in an object, 32 levels deep.
- A refused call lists its first 10 problems (2,000 characters); a tool result is
  at most `MCP_MAX_RESULT_CHARS` (1,500,000).
- Body: no text value over `MCP_MAX_TEXT_CHARS` (32,768) characters, except the
  file and page content arguments of `deploy_site`, `wordpress_request`,
  `wordpress_upload_media` and `update_link_in_bio_profile`. URL arguments are
  refused over 2,048 characters before they are parsed.
- `MCP_MAX_INFLIGHT` (48) requests WORKED ON at once (body received, answer not
  yet written): the shared limit, `server_busy`. Requests waiting on their client
  do not count against it. Open at once in any state: `MCP_MAX_INFLIGHT_PER_CALLER`
  (8) for one connection (`too_many_open_requests`), `MCP_MAX_INFLIGHT_PER_ADDRESS`
  (half of `MCP_MAX_INFLIGHT`) for one address (`too_many_from_address`), and
  `MCP_MAX_OPEN` (8 x `MCP_MAX_INFLIGHT`) in all. Above any of them 429 with
  Retry-After. `mcp_stats` and `/health` report `inFlight` (worked on) and `open`.
- One API answer is at most `MCP_MAX_API_BYTES` (6 MiB) here; redirects from the
  API are never followed; a result is indented only when it is small and shallow.
- A request has `MCP_BODY_MS` (10,000) to send its body (408 `body_timeout`, and
  the connection is dropped) and `MCP_FLUSH_MS` (30,000) to take its answer.
- `MCP_MAX_UNAUTH_PER_MIN` (600) requests a minute from one address with no
  credential (cheap: a 401 or the cached tool list), and `MCP_MAX_REFUSED_PER_MIN`
  (30) credentials a minute from one address that the API was asked about and
  refused. A refused credential is answered from memory for a minute and does not
  count again; a credential that worked in the last hour is never held up.
- `request_api_key` 5 an hour and `retrieve_api_key` 40 an hour per connection.
- Every request to Porkbun has a time limit and a size limit and is dropped when
  the client goes away; documentation pages are cached for five minutes.

On SIGTERM `/health` answers 503 and the process keeps serving for
`MCP_STOP_GRACE_MS` (0 by default; with two processes set it to the target group's
health check interval x unhealthy threshold plus 15 seconds, so the ALB has stopped
sending to it: the ALB's own delay comes on top of the checks). The box runs with
`MCP_STOP_GRACE_MS=25000` and `ROLL_WAIT_S=20` against a 5 s / 2 / 2 health check;
a rolling deploy takes about 100 seconds and, measured with a probe at 5 requests a
second on 2026-12-29, loses none (505 of 505). Then it stops accepting, finishes what is in work (up to 25
seconds), and exits; the unit's `TimeoutStopSec` of 95 is the backstop.
`/health` reports `build`, the deployed commit.

Watching the load: `/health` reports `inFlight` and `maxInFlight` to requests from the box itself, not
through the load balancer (it stays 200 when a
process is full, on purpose: with every process full the ALB would have no target), and once
a minute each process logs `mcp_stats {inFlight, max, callers, oldestMs, clientGone,
minutesFull, rssMb}`. A leak shows as an `inFlight` floor that only rises and an `oldestMs`
that only grows. A request whose client left before it was answered is logged with status 0
and `closed: true`. The requests in work are held as the open responses themselves, and any
that has finished or been destroyed is dropped before counting, so a missed event cannot
leave a slot taken (on 2026-12-30 a counter that could drift left both processes refusing
every signed-in request for about an hour).

Start-up builds the tool lists and checks that validation errors are bounded on
the installed SDK version; if that check fails the process exits instead of serving.

## Checks from outside

```bash
# Discovery: what ChatGPT and Claude read first. `resource` must be exactly this URL.
curl -s https://mcp.porkbun.com/.well-known/oauth-protected-resource
# ...and per restricted path (resource = that path)
curl -s https://mcp.porkbun.com/.well-known/oauth-protected-resource/mcp/no-purchases

# Unauthenticated: must be 401 with WWW-Authenticate pointing at the metadata above.
curl -si -X POST https://mcp.porkbun.com/mcp -d '{}' | grep -iE '^HTTP|www-authenticate'

# The authorization server it points at.
curl -s https://porkbun.com/.well-known/oauth-authorization-server
```

## Things outside this instance that it depends on

1. **The OAuth server on porkbun.com must be deployed** (`/oauth2/*` and the
   `pbo_at_` token branch in `MY_ApiController`). Until it is, every token fails
   validation and the connector answers 401 to everyone.
2. **api.porkbun.com rate limits (done).** All connector traffic arrives from this
   instance's Elastic IP, so the per-IP `limit_req` zones on the API vhost would
   throttle every ChatGPT and Claude user together at a couple of requests a
   second. The EIP is exempt in both `geo $whitelist` blocks of the fleet's
   nginx.conf (identical on every web box). Per-key limits still apply per
   connection, because every connection is its own API key. This only works
   because the server reaches the API over IPv4 (see Networking above).
3. **The API recognises connector traffic (done).** `$config['mcpConnectorIps']`
   in the web app lists the EIP. A request from there that authenticates with a
   connector token (`pbo_at_…`), or with a key pair plus the `X-Porkbun-Connector: 1`
   header the server adds on key-pair calls, skips the IP-based fraud signals (IPQS would
   score this AWS address as a proxy and block real orders over $50; email,
   account, domain and address signals still run), can never be blocked by
   `badIps`, and is labelled as connector traffic in terms-agreement records,
   fraud alerts and the admin orders view. An ordinary API key used from this
   box gets none of that.

4. **Connection keys have no IP allowlist.** Every call comes from this box, so
   an IP restriction on a "(connected app)" key could only disconnect it; the
   API settings page hides the field for those keys and refuses to save one.
   Customers limit a connection with per-key **allowed domains** instead.

**If the Elastic IP ever changes,** update both places together: the two
`geo $whitelist` blocks in nginx.conf (roll out with the fleet nginx script)
and `mcpConnectorIps` in the web app's config.php. Until both change, every
connector user shares one 2 req/s bucket and is fraud-scored on the new
address.

## Tools and paths

One server, three URL paths, defined in `src/profiles.ts`. Every path shares the
OAuth server and the API; the offered tool list differs, and since October 2026 the
sign-in on a restricted path can only grant matching key permissions (no `purchase`
or `funding` on `/mcp/no-purchases`, no `funding` on `/mcp/no-topups`), which the
API enforces. Connections made before then keep full access until they reconnect.

| Path | Tools | Leaves out | For |
|---|---|---|---|
| `/mcp` | 165 | the four sandbox-only tools | everyone who adds the URL themselves (documented everywhere) |
| `/mcp/no-topups` | 160 | + `top_up_account_credit`, `configure_auto_topup`, `top_up_with_usdc`, `get_usdc_topup_status`, `top_up_with_card_mpp` | no listing uses it today (the Claude listing moved to `/mcp/no-purchases`); kept for clients that want purchases without card top-ups |
| `/mcp/no-purchases` | 81 | + `register_domain`, `renew_domain`, `transfer_domain`, `buy_closeout`, `create_hosting`, `create_mailbox`, `renew_mailbox`; the secret-returning `get_ssl_bundle`, `create_wp_credentials`, `create_webhook`, `rotate_webhook_secret`, `setup_mailbox` (returns a generated mailbox password), `retrieve_api_key` (returns a new key pair); `update_transfer_auth_code` (takes a transfer credential) and `set_email_password` (takes a mailbox password); and `cancel_transfer` (refunds), `update_auto_renew` and `update_hosting_auto_renew` (future charges); and, for now, the invoice, phone- and email-verification, email-forwarding, `list_mailboxes`, `request_api_key`, `search_aftermarket`, Link in Bio, WordPress site-management and WordPress content tools, `read_hosting_file` and the agent-naming (ANS) tools (none return secrets, so they can move here once the review concludes), held off until the ChatGPT review of this path concludes. Webhook `secret` fields are redacted in the rest | both directory listings. ChatGPT: OpenAI allows commerce "only for physical goods", no links to checkout pages, no auth secrets in tool output. Claude: Anthropic's policy bars software that "transfers money ... or executes financial transactions on behalf of users" |

`/mcp/no-topups` also leaves out the direct-payment parameters (`pay_with_card`, `card_payment_id`, `pay_with_usdc`, `usdc_checkout_id`) and the text explaining them (profile `omitParams`): the directory version buys from credit only.

The hosted server never has `PORKBUN_X402_PRIVATE_KEY`, so on it `pay_with_usdc` always returns the checkout for the agent's own wallet tool (or the user) to pay, followed by a call with `usdc_checkout_id`; only local installs sign payments themselves.

Named for what they leave out, not the vendor, so a path stays accurate if a
policy changes and another listing with the same rule can reuse it.

Every path (and the npm package) sends the same base MCP server
**instructions** on initialize (`BASE_INSTRUCTIONS` in `src/server.ts`): what
the tools act on, and to offer `deploy_site` when the assistant has built a
static site for one of the user's domains, rather than ending with manual
upload steps. Each restricted path appends what it leaves out; `/mcp/no-topups`
also names the full server at `/mcp`, `/mcp/no-purchases` points nowhere else.
Anything added to the base text reaches both directory listings without review,
so keep it to guidance about these tools. A remaining tool whose
text names a left-out tool gets the profile's note appended (or a full
override), so an assistant is never pointed at a tool it does not have; `/mcp/no-purchases` never links to the buy-credit page. On `/mcp`
the card-charging tools stay on purpose (some clients use them with the user's
OK); their funding text ends with a fallback for assistants that will not
charge a card (the Claude apps refuse): tell the user the shortfall and send
them to "buy account credit".

**Adding a path:** add a profile in `src/profiles.ts` AND its URL to
`$config['oauth2']['resources']` in the web app's config.php. The OAuth server
refuses to issue tokens for a resource it does not list.
