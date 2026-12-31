// Stand-in for porkbun.com + api.porkbun.com on 127.0.0.1:9001. Counts /ping calls.
import http from "node:http";
let pings = 0, publicCalls = [], redirected = false;
const big = "x".repeat(565 * 1024);
http.createServer((req, res) => {
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    const u = req.url;
    const j = (o, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (u === "/_stats") return j({ pings, publicCalls, redirected });
    if (u === "/api/json/v3/ping" && String(req.headers["x-api-key"] || "").startsWith("pk1_good_slow")) {
      // A slow credential check, for the test of clients that leave while it runs.
      pings++;
      return setTimeout(() => j({ status: "SUCCESS", credentialsValid: true, connectionId: createId(String(req.headers["x-api-key"])) }), 400);
    }
    if (u === "/api/json/v3/ping") {
      pings++;
      const key = req.headers["x-api-key"] || "";
      const tok = req.headers["authorization"] || "";
      if (String(key).startsWith("pk1_good") || tok.includes("pbo_at_good")) return j({ status: "SUCCESS", credentialsValid: true, connectionId: createId(String(key) + tok) });
      return j({ status: "ERROR", message: "Invalid API key." }, 401);
    }
    if (u === "/llms-full.txt") { res.writeHead(200, { "content-type": "text/plain" }); return res.end(big); }
    if (u.startsWith("/llms")) { res.writeHead(200, { "content-type": "text/plain" }); return res.end("# docs " + u); }
    if (u.startsWith("/api/json/v3/mock/deep")) {
      // about 300 KB, nested 400 deep: indented, every line would carry up to 800 spaces
      const inner = JSON.stringify(new Array(70000).fill(1));
      res.writeHead(200, { "content-type": "application/json" });
      return res.end('{"status":"SUCCESS","data":' + "[".repeat(400) + inner + "]".repeat(400) + "}");
    }
    if (u.startsWith("/api/json/v3/mock/redirected")) { redirected = true; return j({ status: "SUCCESS" }); }
    if (u.startsWith("/api/json/v3/mock/redirect")) { res.writeHead(307, { location: "http://127.0.0.1:9001/api/json/v3/mock/redirected" }); return res.end(); }
    if (u.startsWith("/api/json/v3/mock/slow")) return setTimeout(() => j({ status: "SUCCESS" }), 2500);
    if (u.startsWith("/api/json/v3/apikey/") || u.startsWith("/api/json/v3/mock")) { publicCalls.push({ u, caller: req.headers["x-porkbun-connector-caller"] || null }); return j({ status: "SUCCESS", authUrl: "https://example/x", requestToken: "t".repeat(20) }); }
    let sent = {}; try { sent = JSON.parse(b || "{}"); } catch {}
    return j({ status: "SUCCESS", path: u, domains: [], sawDryRun: sent.dryRun === true });
  });
}).listen(9001, "127.0.0.1");
function createId(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h.toString(16).padStart(8, "0") + "abcdef01"; }
