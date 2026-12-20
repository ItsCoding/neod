// Throwaway helper for desktop-forward-auth.spike.test.ts (not shipped). Runs INSIDE the dev target with the release's Node.
// A stand-in for neo's service-auth listener (spec 5.4/5.5): the same inputs, the same answers, in-memory state, but no
// neo. It is deliberately strict like the real one must be (a request without `X-Neo-Listener: svc-auth` is refused, host,
// method, upgrade come only from the X-Forwarded-* headers Caddy writes), so the spike proves that Caddy delivers
// everything the real listener needs.
//   node auth-stub.mjs <port> <control port>
// Listener (127.0.0.1:<port>): GET /check, GET /.well-known/neo-desktop/enter?t=<ticket>&next=<path>.
// Control (127.0.0.1:<control port>, no header needed):
//   POST /ticket?host=&session=      -> { ticket }
//   POST /session?id=&live=0|1       -> a session ends or comes back
//   POST /route?host=&auth=neo|none|gone
//   POST /clock?plus=<seconds>       -> moves the stub's clock forward (grant expiry)
//   POST /mode?mode=normal|status|hang|reset|garbage|slow[&code=N][&ms=N]   -> fault injection on /check
//   POST /reset                      -> clears the request log, the mode and the clock (grants and tickets stay)
//   GET  /log                        -> every request the listener saw (headers included) since the last reset
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

const [port, controlPort] = process.argv.slice(2);

const COOKIE = "__Host-neo_svc";
const HOUR = 3600;
const state = {
	clockPlus: 0,
	mode: { mode: "normal", code: 204, ms: 0 },
	sessions: new Map([["s1", true]]),
	routes: new Map([
		["app.lab.example.test", "neo"],
		["other.lab.example.test", "neo"],
		["plain.lab.example.test", "none"],
	]),
	tickets: new Map(),
	grants: new Map(),
	log: [],
};
const now = () => Math.floor(Date.now() / 1000) + state.clockPlus;
const token = () => randomBytes(32).toString("base64url");
const first = (v) => (Array.isArray(v) ? v[0] : (v ?? ""));

const PANEL = "https://neo.lab.example.test";
// The 401 page: one inline script, allowed by its hash, that tells the panel (and nobody else) to issue a new ticket.
const DENY_SCRIPT = `parent.postMessage({type:"neo-svc-auth"},${JSON.stringify(PANEL)})`;
const DENY_PAGE = `<!doctype html><title>neod</title><p>Sign in through the neod desktop.</p><script>${DENY_SCRIPT}</script>`;
const DENY_CSP = `default-src 'none'; script-src 'sha256-${createHash("sha256").update(DENY_SCRIPT).digest("base64")}'; frame-ancestors ${PANEL}`;

/** What the listener decided about the request it is answering (the test reads it from /log). */
const decide = (decision) => {
	const entry = state.log.at(-1);
	if (entry) entry.decision = decision;
};

function deny(res, status, reason) {
	decide(reason);
	res.writeHead(status, {
		"content-type": status === 401 ? "text/html; charset=utf-8" : "text/plain",
		"cache-control": "no-store",
		"x-neo-deny-reason": reason,
		"content-security-policy": DENY_CSP,
	});
	res.end(status === 401 ? DENY_PAGE : `refused: ${reason}`);
}

/** The grant cookie, or null; throws "duplicate" when the name appears twice (ambiguity is a denial). */
function grantCookie(header) {
	const found = [];
	for (const part of header.split(";")) {
		const trimmed = part.trim();
		const eq = trimmed.indexOf("=");
		if (eq > 0 && trimmed.slice(0, eq) === COOKIE)
			found.push(trimmed.slice(eq + 1));
	}
	if (found.length > 1) throw new Error("duplicate");
	return found[0] ?? null;
}

function check(req, res) {
	const host = first(req.headers["x-forwarded-host"]);
	const method = first(req.headers["x-forwarded-method"]);
	const upgrade = first(req.headers["x-forwarded-upgrade"]) !== "";
	let value;
	try {
		value = grantCookie(first(req.headers.cookie));
	} catch {
		return deny(res, 401, "duplicate-grant");
	}
	if (!value) return deny(res, 401, "no-grant");
	const grant = state.grants.get(value);
	if (!grant) return deny(res, 401, "unknown-grant");
	if (grant.expiresAt <= now()) return deny(res, 401, "expired");
	if (grant.host !== host) return deny(res, 401, "wrong-host");
	const auth = state.routes.get(host);
	if (auth === undefined) return deny(res, 401, "route-gone");
	if (auth !== "neo") return deny(res, 401, "route-not-neo");
	if (state.sessions.get(grant.sessionId) !== true)
		return deny(res, 401, "session-ended");
	// the fetch-metadata gate (5.4)
	const site = first(req.headers["sec-fetch-site"]);
	const mode = first(req.headers["sec-fetch-mode"]);
	const origin = first(req.headers.origin);
	const safe = method === "GET" || method === "HEAD";
	if (safe && !upgrade) {
		if (!(site === "same-origin" || site === "none" || mode === "navigate"))
			return deny(res, 403, "fetch-metadata");
	} else if (
		!(site === "same-origin" || (site === "" && origin === `https://${host}`))
	)
		return deny(res, 403, "fetch-metadata-unsafe");
	decide("ok");
	res.writeHead(204);
	res.end();
}

function enter(req, res) {
	const host = first(req.headers["x-forwarded-host"]);
	const url = new URL(req.url, "http://listener.invalid");
	const ticket = state.tickets.get(url.searchParams.get("t") ?? "");
	state.tickets.delete(url.searchParams.get("t") ?? "");
	const next = url.searchParams.get("next") ?? "/";
	if (
		!ticket ||
		ticket.expiresAt <= now() ||
		ticket.host !== host ||
		state.sessions.get(ticket.sessionId) !== true
	)
		return deny(res, 403, "bad-ticket");
	if (!next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\"))
		return deny(res, 403, "bad-next");
	const grant = token();
	const maxAge = 12 * HOUR;
	state.grants.set(grant, {
		sessionId: ticket.sessionId,
		host,
		expiresAt: now() + maxAge,
	});
	decide("enter-ok");
	res.writeHead(302, {
		location: next,
		"set-cookie": `${COOKIE}=${grant}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`,
		"referrer-policy": "no-referrer",
		"cache-control": "no-store",
	});
	res.end();
}

createServer((req, res) => {
	state.log.push({
		method: req.method,
		url: req.url,
		httpVersion: req.httpVersion,
		headers: req.headers,
		rawHeaders: req.rawHeaders,
		socket: { remote: req.socket.remoteAddress },
	});
	if (first(req.headers["x-neo-listener"]) !== "svc-auth")
		return deny(res, 403, "no-listener-header");
	const path = new URL(req.url, "http://listener.invalid").pathname;
	if (path === "/.well-known/neo-desktop/enter" && req.method === "GET")
		return enter(req, res);
	if (path !== "/check" || req.method !== "GET") {
		res.writeHead(404);
		return void res.end("not found");
	}
	const { mode, code, ms } = state.mode;
	if (mode === "hang") return; // never answers
	if (mode === "reset") return void req.socket.destroy();
	if (mode === "garbage") {
		req.socket.write("this is not http\r\n\r\n");
		return void req.socket.destroy();
	}
	if (mode === "status") {
		res.writeHead(code, {
			"content-type": "text/plain",
			"x-neo-deny-reason": `status-${code}`,
			...(code >= 300 && code < 400
				? { location: "https://login.invalid/" }
				: {}),
			"set-cookie": "from-listener=1; Path=/",
		});
		return void res.end(`listener answered ${code}`);
	}
	if (mode === "slow") return void setTimeout(() => check(req, res), ms);
	check(req, res);
}).listen(Number(port), "127.0.0.1", () => console.log(`auth stub on ${port}`));

createServer((req, res) => {
	const url = new URL(req.url, "http://control.invalid");
	const q = url.searchParams;
	res.setHeader("content-type", "application/json");
	if (req.method === "GET" && url.pathname === "/log")
		return void res.end(JSON.stringify(state.log));
	if (req.method !== "POST") {
		res.writeHead(404);
		return void res.end("{}");
	}
	switch (url.pathname) {
		case "/ticket": {
			const ticket = token();
			state.tickets.set(ticket, {
				host: q.get("host"),
				sessionId: q.get("session") ?? "s1",
				expiresAt: now() + 30,
			});
			return void res.end(JSON.stringify({ ticket }));
		}
		case "/session":
			state.sessions.set(q.get("id") ?? "s1", q.get("live") !== "0");
			break;
		case "/route":
			if (q.get("auth") === "gone") state.routes.delete(q.get("host"));
			else state.routes.set(q.get("host"), q.get("auth"));
			break;
		case "/clock":
			state.clockPlus += Number(q.get("plus") ?? "0");
			break;
		case "/mode":
			state.mode = {
				mode: q.get("mode") ?? "normal",
				code: Number(q.get("code") ?? "204"),
				ms: Number(q.get("ms") ?? "0"),
			};
			break;
		case "/reset":
			state.log = [];
			state.mode = { mode: "normal", code: 204, ms: 0 };
			state.clockPlus = 0;
			state.sessions.set("s1", true);
			state.routes.set("app.lab.example.test", "neo");
			state.routes.set("other.lab.example.test", "neo");
			state.routes.set("plain.lab.example.test", "none");
			break;
		default:
			res.writeHead(404);
			return void res.end("{}");
	}
	res.end("{}");
}).listen(Number(controlPort), "127.0.0.1");
