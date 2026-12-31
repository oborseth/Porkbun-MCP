const B = "http://127.0.0.1:8787";
const good = { "X-API-Key": "pk1_good_aaaaaaaa", "X-Secret-API-Key": "sk1_good_aaaaaaaa" };
let fails = 0;
const ok = (name, cond, note = "") => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}${note ? "  [" + note + "]" : ""}`); if (!cond) fails++; };
const post = async (path, body, headers = {}, raw = false) => {
  const t = Date.now();
  const r = await fetch(B + path, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: raw ? body : JSON.stringify(body) });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch {}
  return { status: r.status, text, json, ms: Date.now() - t, headers: r.headers };
};
const callMsg = (name, args, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const stats = async () => (await fetch("http://127.0.0.1:9001/_stats")).json();
const rss = async () => { const r = await fetch(B + "/health"); return r.status; };
const toolText = (r) => r.json?.result?.content?.[0]?.text ?? "";

// ── normal behaviour still works
let r = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
ok("anonymous tools/list answers", r.status === 200 && r.json?.result?.tools?.length > 100, `${r.json?.result?.tools?.length} tools, ${r.text.length} bytes, ${r.ms} ms`);
const nTools = r.json?.result?.tools?.length;
r = await post("/mcp/no-purchases", { jsonrpc: "2.0", id: "a", method: "tools/list" });
ok("anonymous tools/list on /mcp/no-purchases is its own list", r.status === 200 && r.json?.result?.tools?.length < nTools && r.json.id === "a", `${r.json?.result?.tools?.length} tools`);
r = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
ok("anonymous initialize is still 401 with WWW-Authenticate", r.status === 401 && /resource_metadata/.test(r.headers.get("www-authenticate") || ""));
r = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, good);
ok("initialize with a key pair", r.status === 200 && r.json?.result?.serverInfo?.name === "porkbun-mcp");
r = await post("/mcp", { jsonrpc: "2.0", id: 7, method: "tools/list" }, good);
ok("authenticated tools/list", r.status === 200 && r.json?.result?.tools?.length === nTools && r.json.id === 7);
r = await post("/mcp", callMsg("read_doc", { topic: "full" }), good);
ok("read_doc full returns the reference", r.status === 200 && toolText(r).length > 500000, `${toolText(r).length} chars`);
r = await post("/mcp", callMsg("list_domains", {}), good);
ok("an ordinary API tool call works", r.status === 200 && !r.json?.result?.isError, toolText(r).slice(0, 60).replace(/\s+/g, " "));
r = await post("/mcp", [{ jsonrpc: "2.0", method: "notifications/initialized" }, callMsg("list_doc_topics", {})], good);
ok("a notification plus one call in a batch is accepted", r.status === 200);

// ── report 1: lists of invalid items
r = await post("/mcp", callMsg("request_api_key", { name: "x", scopes: new Array(100000).fill(0) }), good);
ok("100,000 invalid list items: refused with a short readable error", r.status === 200 && r.json?.result?.isError && r.text.length < 1000, `${r.text.length} bytes, ${r.ms} ms`);
r = await post("/mcp", callMsg("import_dns_records", { domain: "example.com", records: new Array(900).fill({}) }), good);
ok("900 empty records (inside the shape limit): error text is bounded", r.status === 200 && r.json?.result?.isError && r.text.length < 2600 && /and \d+ more/.test(toolText(r)), `${r.text.length} bytes, ${r.ms} ms`);
r = await post("/mcp", new Array(5).fill(0).map((_, i) => callMsg("request_api_key", { name: "x", scopes: new Array(100).fill(0) }, i + 1)), good);
ok("batch of 5 calls: refused (one call per request)", r.status === 400 && r.json?.error === "one_call_per_request");
r = await post("/mcp", new Array(20).fill(0).map((_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/list" })), good);
ok("authenticated batch of 20 tools/list: refused", r.status === 400);
r = await post("/mcp", new Array(6).fill({ jsonrpc: "2.0", method: "notifications/x" }), good);
ok("more than 5 messages: refused", r.status === 400 && r.json?.error === "batch_too_large");
// deep nesting
let deep = "0"; for (let i = 0; i < 5000; i++) deep = "[" + deep + "]";
r = await post("/mcp", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_doc","arguments":{"topic":${deep}}}}`, good, true);
ok("5,000 levels of nesting: refused with a short error", r.status === 200 && r.json?.result?.isError && /nested/.test(toolText(r)));

// ── report 3: one long text value (HS 3557815345). Node 22 parses a host name made of combining
// accents in time that grows with the square of its length, and the process is one thread.
const accents = "https://a" + "\u0301".repeat(60000) + "\u0323".repeat(60000) + ".com/";
for (const [tool, args] of [["create_webhook", { url: accents }], ["update_webhook", { id: "1", url: accents }], ["create_url_forward", { domain: "example.com", location: accents }], ["register_ans_agent", { endpoint_url: accents, identity_csr_pem: "x", metadata_url: accents }]]) {
  r = await post("/mcp", callMsg(tool, args), good);
  ok(`${tool}: a 240 KB accented URL is refused at once`, r.status === 200 && r.json?.result?.isError && r.ms < 300 && r.text.length < 1500, `${r.ms} ms`);
}
// under the general limit, so only the URL argument's own limit stops it before the parser runs
const shortAccents = "https://a" + "\u0301".repeat(7000) + "\u0323".repeat(7000) + ".com/";
r = await post("/mcp", callMsg("create_webhook", { url: shortAccents, events: 1 }), good);
ok("a 14,000 character accented URL never reaches the URL parser", r.status === 200 && r.json?.result?.isError && r.ms < 60, `${r.ms} ms`);
r = await post("/mcp", callMsg("update_contact", { email: "a".repeat(20000) + "@" + "b".repeat(9000) }), good);
ok("an overlong email is refused at once", r.status === 200 && r.json?.result?.isError && r.ms < 100, `${r.ms} ms`);
r = await post("/mcp", callMsg("list_dns_records", { domain: "a".repeat(40000) }), good);
ok("40,000 characters in an ordinary argument: refused, and the error says which limit", r.status === 200 && r.json?.result?.isError && /characters/.test(toolText(r)) && r.text.length < 1000, toolText(r).slice(0, 90));
r = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x".repeat(40000), arguments: {} } }, good);
ok("40,000 characters as the tool name: refused", r.status === 200 && r.json?.result?.isError && r.text.length < 1000);
r = await post("/mcp", callMsg("deploy_site", { domain: "example.com", files: [{ path: "index.html", text: "<p>" + "x".repeat(200000) + "</p>" }] }), good);
ok("a 200 KB page in deploy_site is still accepted", r.status === 200 && !/characters/.test(toolText(r)), toolText(r).slice(0, 70).replace(/\s+/g, " "));
r = await post("/mcp", callMsg("wordpress_request", { domain: "example.com", method: "POST", path: "/wp/v2/posts", body: { content: "y".repeat(200000) } }), good);
ok("a 200 KB post body in wordpress_request is still accepted", r.status === 200 && !/characters/.test(toolText(r)), toolText(r).slice(0, 70).replace(/\s+/g, " "));
r = await post("/mcp", callMsg("deploy_site", { domain: "a".repeat(40000), files: [] }), good);
ok("... but the long-text allowance covers only the file fields", r.status === 200 && r.json?.result?.isError && /characters/.test(toolText(r)));

// ── found in review 2026-12-30
for (const [tool, args] of [["delete_dns_record", { domain: "example.com", record_id: ".." }], ["delete_dns_record", { domain: "example.com", record_id: "." }]]) {
  r = await post("/mcp", callMsg(tool, args), good);
  ok(`${tool} ${JSON.stringify(Object.values(args).pop())}: refused, nothing sent`, r.status === 200 && r.json?.result?.isError && /Nothing was sent/.test(toolText(r)), toolText(r).slice(0, 60));
}
r = await post("/mcp", callMsg("delete_dns_record", { domain: "example.com", record_id: "12345" }), good);
ok("an ordinary id still goes through", r.status === 200 && !/Nothing was sent/.test(toolText(r)), toolText(r).slice(0, 70).replace(/\s+/g, " "));
r = await post("/mcp", callMsg("list_domains", { tlds: new Array(1000).fill("%".repeat(900)) }), good);
ok("list_domains with 900 KB of filters: refused before a query string is built", r.status === 200 && r.json?.result?.isError && r.ms < 60, `${r.ms} ms`);
r = await post("/mcp", callMsg("list_domains", { tlds: ["com", "io"], name_contains: "shop" }), good);
ok("list_domains with ordinary filters still works", r.status === 200 && !r.json?.result?.isError && /tlds/.test(toolText(r)), toolText(r).slice(0, 90).replace(/\s+/g, " "));
r = await post("/mcp", callMsg("mock_call", { path: "deep" }), good);
ok("a 300 KB answer nested 400 deep is returned compact, not indented to 100 MB", r.status === 200 && r.text.length < 700000, `${r.text.length} bytes, ${r.ms} ms`);
r = await post("/mcp", callMsg("mock_call", { path: "redirect" }), good);
ok("a redirect from the API is not followed", r.status === 200 && r.json?.result?.isError && /redirect/.test(toolText(r)) && !(await stats()).redirected, toolText(r).slice(0, 70));

// ── the rehearsal flag by any spelling (HS 3559194103)
const rec = { domain: "example.com", type: "A", content: "192.0.2.1" };
for (const [label, extra, want] of [["dry_run", { dry_run: true }, true], ["dryRun", { dryRun: true }, true], ["DryRun", { DryRun: true }, true], ["dry-run", { "dry-run": true }, true], ["no flag", {}, false], ["dryRun false", { dryRun: false }, false]]) {
  r = await post("/mcp", callMsg("create_dns_record", { ...rec, ...extra }), good);
  ok(`create_dns_record with ${label}: the API ${want ? "is" : "is not"} told it is a dry run`, r.status === 200 && !r.json?.result?.isError && toolText(r).includes(`"sawDryRun": ${want}`), toolText(r).replace(/\s+/g, " ").slice(0, 80));
}
r = await post("/mcp", callMsg("create_dns_record", { ...rec, dry_run: false, dryRun: true }), good);
ok("both spellings sent and they disagree: it is a dry run", r.status === 200 && toolText(r).includes('"sawDryRun": true'));
for (const k of ["dryrunmode", "simulate", "validateOnly", "preview"]) {
  r = await post("/mcp", callMsg("create_dns_record", { ...rec, [k]: true }), good);
  ok(`create_dns_record with unknown \`${k}\`: refused, not run for real`, r.status === 200 && /nothing was done/.test(r.text) && /dry_run/.test(r.text), r.text.slice(0, 70));
}
r = await post("/mcp", callMsg("create_dns_record", { ...rec, colour: "blue" }), good);
ok("an unrelated unknown argument is still dropped and the call runs", r.status === 200 && !r.json?.result?.isError && toolText(r).includes('"sawDryRun": false'));
r = await post("/mcp/no-topups", callMsg("renew_domain", { domain: "example.com", cost: 100, payWithCard: true, pay_with_card: true }), good);
ok("a hidden pay-direct argument is not brought back by another spelling", r.status === 200 && !/payWith|pay_with/.test(toolText(r)));

// ── report 2: big replies and open requests
const many = await Promise.all(new Array(30).fill(0).map(() => post("/mcp", callMsg("mock_call", { path: "slow" }), good)));
const s200 = many.filter((x) => x.status === 200).length, s429 = many.filter((x) => x.status === 429).length;
ok("30 slow calls open at once from one caller: 8 served, the rest 429", s200 === 8 && s429 === 22, `${s200} x 200, ${s429} x 429`);
ok("... and the 429 carries Retry-After", many.find((x) => x.status === 429)?.headers.get("retry-after") === "2");
// each caller from its own address (the last X-Forwarded-For entry, as the load balancer sets it)
const callers = new Array(7).fill(0).map((_, c) => ({ "X-API-Key": "pk1_good_caller" + c + "aaa", "X-Secret-API-Key": "sk1_good_aaaaaaaa", "X-Forwarded-For": "198.51.100." + (c + 1) }));
for (const h of callers) await post("/mcp", callMsg("list_doc_topics", {}), h);   // validate each first
const wide = await Promise.all(callers.flatMap((h) => new Array(8).fill(0).map(() => post("/mcp", callMsg("mock_call", { path: "slow" }), h))));
const w200 = wide.filter((x) => x.status === 200).length;
ok("7 callers x 8 open requests (56): 48 served in total, the rest 429", w200 === 48 && wide.length - w200 === 8, `${w200} x 200, ${wide.length - w200} x 429`);
// one address, many keys: it gets half the server and no more
const oneAddr = new Array(5).fill(0).map((_, c) => ({ "X-API-Key": "pk1_good_sameaddr" + c + "a", "X-Secret-API-Key": "sk1_good_aaaaaaaa", "X-Forwarded-For": "198.51.100.77" }));
for (const h of oneAddr) await post("/mcp", callMsg("list_doc_topics", {}), h);
const same = await Promise.all(oneAddr.flatMap((h) => new Array(8).fill(0).map(() => post("/mcp", callMsg("mock_call", { path: "slow" }), h))));
const a200 = same.filter((x) => x.status === 200).length;
ok("5 keys x 8 open requests from ONE address (40): 24 served, the rest 429", a200 === 24 && same.length - a200 === 16, `${a200} x 200, ${same.length - a200} x 429`);
// requests that send headers and never a body (about 230 bytes each): 12 keys x 8 from 4 addresses
{
  const net = await import("node:net");
  const socks = [];
  const hold = (c) => ({ "X-API-Key": "pk1_good_holder" + String(c).padStart(2, "0") + "a", "X-Secret-API-Key": "sk1_good_aaaaaaaa", "X-Forwarded-For": "203.0.113." + (1 + (c % 4)) });
  for (let c = 0; c < 12; c++) await post("/mcp", callMsg("list_doc_topics", {}), hold(c));
  for (let c = 0; c < 12; c++) for (let i = 0; i < 8; i++) {
    const h = hold(c), sock = net.connect(8787, "127.0.0.1"); socks.push(sock); sock.on("error", () => {}); sock.resume();
    sock.write(`POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nX-API-Key: ${h["X-API-Key"]}\r\nX-Secret-API-Key: sk1_good_aaaaaaaa\r\nX-Forwarded-For: ${h["X-Forwarded-For"]}\r\nContent-Length: 100\r\n\r\n`);
  }
  await new Promise((res) => setTimeout(res, 800));
  r = await post("/mcp", callMsg("list_domains", {}), good);
  ok("96 requests that never send a body do not make the server busy for others", r.status === 200 && !r.json?.result?.isError, `HTTP ${r.status}`);
  r = await post("/mcp", callMsg("list_domains", {}), hold(0));
  ok("... and the caller holding them is told it has too many open", r.status === 429);
  let closed = 0; for (const sock of socks) sock.on("close", () => closed++);
  await new Promise((res) => setTimeout(res, 3800));
  ok("... and each is dropped when its body has not arrived in time", closed === socks.length, `${closed} of ${socks.length} closed`);
  for (const sock of socks) sock.destroy();
  r = await post("/mcp", callMsg("list_domains", {}), hold(0));
  ok("... after which that caller is served again", r.status === 200);
}
r = await post("/mcp", callMsg("list_doc_topics", {}), good);
ok("... and the slots come back when the requests finish", r.status === 200);
let st = await stats();
// ── clients that leave while their credential is being checked must not keep a slot (HS 3557957976)
{
  const http = await import("node:http");
  const leave = (key) => new Promise((done) => {
    const body = JSON.stringify(callMsg("list_doc_topics", {}));
    const rq = http.request({ host: "127.0.0.1", port: 8787, path: "/mcp", method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "content-length": Buffer.byteLength(body), "X-API-Key": key, "X-Secret-API-Key": "sk1_good_aaaaaaaa" } });
    rq.on("error", () => {});
    rq.end(body);
    setTimeout(() => { rq.destroy(); done(); }, 120);   // the mock answers this key's check after 400 ms
  });
  // 80 requests on 10 fresh credentials (each check is slow once, then cached for 30 s, so use new keys per wave)
  // Ten at a time, and each wave's checks are left to finish before the next: at most 16 checks run
  // at once, and a request refused for that reason never reaches the slot count this test is about.
  for (let wave = 0; wave < 8; wave++) {
    await Promise.all(new Array(10).fill(0).map((_, i) => leave(`pk1_good_slow_w${wave}k${i}aaaa`)));
    await new Promise((r) => setTimeout(r, 500));
  }
  await new Promise((r) => setTimeout(r, 500));
  r = await post("/mcp", callMsg("list_doc_topics", {}), good);
  ok("80 clients that left during the credential check hold no slots afterwards", r.status === 200 && !r.json?.result?.isError, `status ${r.status}`);
  const after = await Promise.all(new Array(8).fill(0).map(() => post("/mcp", callMsg("mock_call", { path: "slow" }), good)));
  ok("... and the full per-caller allowance is still there", after.every((x) => x.status === 200), `${after.filter((x) => x.status === 200).length} of 8`);
}
// ── an id the connector cannot echo is refused, not let through unchecked (HS 3557822250)
r = await post("/mcp", { jsonrpc: "2.0", id: "x".repeat(201), method: "tools/list" }, good);
ok("tools/list with a 201-character id: refused", r.status === 400 && r.json?.error === "invalid_id");
r = await post("/mcp", { jsonrpc: "2.0", id: { a: 1 }, method: "tools/call", params: { name: "list_doc_topics", arguments: {} } }, good);
ok("tools/call with an object as id: refused", r.status === 400 && r.json?.error === "invalid_id");
r = await post("/mcp", [{ jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 5, method: "tools/list" }], good);
ok("tools/list beside a notification is still answered from memory", r.status === 200 && Array.isArray(r.json) && r.json[0]?.result?.tools?.length === nTools, `${r.ms} ms`);

// ── mock_call path
r = await post("/mcp", callMsg("mock_call", { path: "../apikey/request" }), good);
st = await stats();
ok("mock_call ../ is refused and nothing is sent upstream", r.json?.result?.isError && !st.publicCalls.some((c) => c.u.includes("apikey/request")));
r = await post("/mcp", callMsg("mock_call", { path: "dns/create/example.com" }), good);
ok("mock_call with a normal path still works", r.status === 200 && !r.json?.result?.isError);
r = await post("/mcp", callMsg("read_doc", { topic: ".." }), good);
ok("read_doc '..' stays inside /llms", r.status === 200 && /# docs \/llms/.test(toolText(r)));

// ── report 4: shared quota
let served = 0, limited = 0;
for (let i = 0; i < 8; i++) { r = await post("/mcp", callMsg("request_api_key", { name: "x" }), good); if (r.json?.result?.isError) limited++; else served++; }
ok("request_api_key: 5 an hour per connection, then a readable refusal", served === 5 && limited === 3, `${served} served, ${limited} refused`);
let slipped = 0;
for (const id of ["y".repeat(201), null, { a: 1 }, 1.5e400]) { r = await post("/mcp", { jsonrpc: "2.0", id, method: "tools/call", params: { name: "request_api_key", arguments: { name: "x" } } }, good); if (r.status === 200 && !r.json?.result?.isError) slipped++; }
r = await post("/mcp", { jsonrpc: "2.0", method: "tools/call", params: { name: "request_api_key", arguments: { name: "x" } } }, good);
if (r.status === 200) slipped++;
const reqCalls = (await stats()).publicCalls.filter((c) => c.u.endsWith("/apikey/request")).length;
ok("request_api_key past its limit with an odd id or no id: none gets through", slipped === 0 && reqCalls === 5, `${slipped} slipped, ${reqCalls} reached the API`);
st = await stats();
ok("... and the API is told which caller it was", st.publicCalls.filter((c) => c.u.endsWith("/apikey/request")).every((c) => /^[a-f0-9]{8,64}$/.test(c.caller || "")), st.publicCalls.find((c) => c.u.endsWith("/apikey/request"))?.caller);

// ── bad credentials: not re-checked, and capped per address
const before = (await stats()).pings;
const bad = { "X-API-Key": "pk1_bad_aaaaaaaaa", "X-Secret-API-Key": "sk1_bad_aaaaaaaaa" };
for (let i = 0; i < 10; i++) r = await post("/mcp", callMsg("list_domains", {}), bad);
ok("the same bad key 10 times: one check at the API", (await stats()).pings - before === 1 && r.status === 401, `${(await stats()).pings - before} pings`);
const before2 = (await stats()).pings;
let got429 = 0;
for (let i = 0; i < 80; i++) { r = await post("/mcp", callMsg("list_domains", {}), { "X-API-Key": "pk1_bad_" + String(i).padStart(9, "b"), "X-Secret-API-Key": "sk1_bad_aaaaaaaaa" }); if (r.status === 429) got429++; }
const pingsFor80 = (await stats()).pings - before2;
ok("80 different bad keys from one address: checks stop at 30 a minute", pingsFor80 <= 30 && got429 >= 50, `${pingsFor80} pings, ${got429} x 429`);
const fresh = { "X-API-Key": "pk1_good_neverseen01", "X-Secret-API-Key": "sk1_good_aaaaaaaa" };
r = await post("/mcp", callMsg("list_doc_topics", {}), fresh);
ok("... a credential never seen before has to wait while the address is spent", r.status === 429);
r = await post("/mcp", callMsg("list_doc_topics", {}), good);
ok("... while a caller with a good credential is still served", r.status === 200 && !r.json?.result?.isError);
r = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
ok("... and requests with no credential from that address are still answered", r.status === 200);
let anon429 = 0;
const burst = await Promise.all(new Array(700).fill(0).map(() => post("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize" })));
anon429 = burst.filter((x) => x.status === 429).length;
ok("700 requests with no credential in a minute: the last ones are told to wait", anon429 > 50 && anon429 < 150 && burst.filter((x) => x.status === 401).length > 500, `${anon429} x 429`);
r = await post("/mcp", callMsg("list_doc_topics", {}), good);
ok("... while a signed-in caller from that address is still served", r.status === 200 && !r.json?.result?.isError);

// ── memory: replay the reported attacks and look at the process
const oneMb = JSON.stringify(new Array(5).fill(0).map((_, i) => callMsg("request_api_key", { name: "x", scopes: new Array(99000).fill(0) }, i + 1)));
for (let i = 0; i < 10; i++) r = await post("/mcp", oneMb, good, true);
ok(`report 1 as sent (1 MB batch of 5 x 99,000 zeros), 10 times: refused, process alive`, r.status === 400 && (await rss()) === 200, `${oneMb.length} bytes each`);
const batch20 = new Array(20).fill(0).map((_, i) => callMsg("read_doc", { topic: "full" }, i + 1));
const flood = await Promise.all(new Array(20).fill(0).map(() => post("/mcp", batch20, good)));
ok("report 2 as sent (20 batches of 20 read_doc full at once): refused, process alive", flood.every((x) => x.status === 400 || x.status === 429) && (await rss()) === 200);
const recs = new Array(20).fill(0).map((_, i) => callMsg("import_dns_records", { domain: "example.com", records: new Array(15000).fill({}) }, i + 1));
r = await post("/mcp", recs, good);
ok("the 882 KB import_dns_records batch: refused, process alive", r.status === 400 && (await rss()) === 200);
// ── the load is reported, and nothing is left open once the tests are done
await new Promise((r) => setTimeout(r, 3200));
const health = await (await fetch(B + "/health")).json();
const outside = await (await fetch(B + "/health", { headers: { "X-Forwarded-For": "203.0.113.9" } })).json();
ok("/health through the load balancer does not show the load", outside.ok === true && !("inFlight" in outside) && !("maxInFlight" in outside));
ok("/health reports the requests in work, and none is left over", health.ok === true && health.inFlight === 0 && health.maxInFlight > 0, JSON.stringify({ inFlight: health.inFlight, max: health.maxInFlight }));
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
