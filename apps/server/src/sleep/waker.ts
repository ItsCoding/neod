// The waker (scale-to-zero spec 7.2): what the gate of a sleeping route asks. It runs on a unix socket only Caddy and neo
// reach; it gets the request without body, cookie or credentials, holds it while the stack wakes and answers either
// "proceed" (Caddy then forwards the request it has been holding) or the answer for the visitor. It never touches the
// app's requests itself, so nothing is ever buffered or sent twice, and it shows nothing about neo or the host.
import { createHash } from "node:crypto";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { BlockList } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { WAKE_PREFIX, WAKE_PROCEED_HEADER } from "../gateway/caddy-sleep.js";
import { pageHtml } from "../gateway/pages.js";
import type { Sleeper, SleepTier, WakePolicy } from "./engine.js";

export interface WakeTarget {
	/** The stack's name, shown on the waiting page to the owner's own networks (never to the public). */
	name: string;
	/** Of the route asked. */
	policy: WakePolicy;
	/** The owner's paths that never wake. */
	ignore: string[];
	sleeper: Pick<Sleeper, "demand" | "record">;
	/** The usual wake time, from the last wakes. */
	typicalMs(): number | null;
}

export interface WakerDeps {
	target(slot: string): WakeTarget | null;
	/** A browser navigation gets the waiting page after this. */
	pageAfterMs?: number;
	/** Anything else is held this long at most. */
	holdMs?: number;
	busyPollMs?: number;
	/** Requests held at once for one stack; more are told to come back. */
	maxWaiting?: number;
	/** Requests per second the waker looks at for one stack and source tier: more are refused before neo is asked. */
	maxPerSecond?: number;
}

/** Below the gate's own wait for an answer (caddy-sleep.ts). */
const HOLD_MS = 30_000;
const PAGE_AFTER_MS = 8_000;
// nothing in the paths, the answers or the header names says what is behind: public visitors see them
export const WAKE_STATUS_PATH = "/.wake/status";
export const WAKE_START_PATH = "/.wake/start";

const tailnet = new BlockList();
tailnet.addSubnet("100.64.0.0", 10, "ipv4");

const PLAIN = "Application unavailable. Please try again.\n";

const header = (req: IncomingMessage, name: string): string => {
	const value = req.headers[name];
	return typeof value === "string" ? value : "";
};

const isPublic = (tier: SleepTier): boolean =>
	tier === "public" || tier === "public-access";

function tierOf(req: IncomingMessage): SleepTier {
	const tier = header(req, "x-neo-wake-tier");
	if (tier === "public" || tier === "public-access") return tier;
	const client = header(req, "x-neo-wake-client");
	return /^\d+\.\d+\.\d+\.\d+$/.test(client) && tailnet.check(client)
		? "tailnet"
		: "lan";
}

function send(
	res: ServerResponse,
	status: number,
	headers: Record<string, string> = {},
	body = "",
): void {
	if (res.writableEnded || res.destroyed) return;
	res.writeHead(status, {
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
		...headers,
	});
	res.end(body);
}

/** A page in neo's look, with at most one script, allowed by its hash. */
function page(
	res: ServerResponse,
	def: { code: string; title: string; line: string; next: string },
	tier: SleepTier,
	extra: string,
	script?: string,
	retryAfter?: number,
): void {
	const hash = script
		? `; script-src 'sha256-${createHash("sha256").update(script).digest("base64")}'; connect-src 'self'`
		: "";
	send(
		res,
		503,
		{
			"Content-Type": "text/html; charset=utf-8",
			"Referrer-Policy": "no-referrer",
			// frame-ancestors is the gateway's header on the routes the panel may frame
			"Content-Security-Policy": `default-src 'none'; style-src-attr 'unsafe-inline'${hash}; base-uri 'none'; form-action 'none'`,
			...(retryAfter ? { "Retry-After": String(retryAfter) } : {}),
		},
		pageHtml(
			{
				...def,
				status: 503,
				host: "",
				plain: "",
				brand: isPublic(tier) ? "" : undefined,
			},
			script,
			extra,
		),
	);
}

// Reloads the same URL (path, query and fragment) once the gate is gone or says awake. Whatever is not neo's status
// answer comes from the app: it is up. A gateway error means neo is restarting: keep asking.
const WAIT_SCRIPT = `const t=setInterval(async()=>{try{const r=await fetch("${WAKE_STATUS_PATH}",{cache:"no-store"});if(r.status>=502)return;const s=await r.json().catch(()=>null);if(s&&s.wake){if(s.failed){clearInterval(t);const h=document.querySelector("h1");h.textContent=h.textContent.replace(/^Waking (.*)…$/,"Couldn't wake $1");document.querySelector("main p").textContent="The owner has been notified.";document.querySelector("progress").remove();return}if(s.state!=="awake"&&s.state!=="stopped")return}clearInterval(t);location.reload()}catch{}},1000)`;

const START_SCRIPT = `const b=document.querySelector("button");b.onclick=async()=>{b.disabled=true;try{const r=await fetch("${WAKE_START_PATH}",{method:"POST",headers:{"X-Wake-Start":"1"}});if(r.status===202){location.reload();return}}catch{}b.textContent="Try again";b.disabled=false}`;

const BUTTON = `<button type="button" style="margin-top:16px;border:0;border-radius:8px;padding:10px 18px;font:inherit;background:#0b63e5;color:#fff;cursor:pointer">Start</button>`;

/** What the page calls the app: a public visitor learns nothing of the stack behind the name. */
function called(target: WakeTarget, tier: SleepTier): string {
	return isPublic(tier) ? "the application" : target.name;
}

function waitingPage(
	res: ServerResponse,
	target: WakeTarget,
	tier: SleepTier,
): void {
	const typical = target.typicalMs();
	page(
		res,
		{
			code: "Waking",
			title: `Waking ${called(target, tier)}…`,
			line:
				typical === null
					? "Starting the application."
					: `Usually about ${Math.max(1, Math.round(typical / 1000))} s.`,
			next: "This page reloads when it is ready.",
		},
		tier,
		`<progress aria-label="Starting" style="width:100%;margin-top:16px"></progress><noscript><meta http-equiv="refresh" content="3"></noscript>`,
		WAIT_SCRIPT,
	);
}

function failedPage(
	res: ServerResponse,
	target: WakeTarget,
	tier: SleepTier,
): void {
	page(
		res,
		{
			code: "503",
			title: `Couldn't wake ${called(target, tier)}`,
			line: "The owner has been notified.",
			next: "Reload the page to try again.",
		},
		tier,
		"",
		undefined,
		30,
	);
}

/** A browser asking for a page, which can show one. */
function isNavigation(req: IncomingMessage, method: string): boolean {
	const mode = header(req, "sec-fetch-mode");
	return (
		method === "GET" &&
		/text\/html/i.test(header(req, "accept")) &&
		(mode === "" || mode === "navigate") &&
		!header(req, "x-requested-with") &&
		!header(req, "x-neo-wake-upgrade")
	);
}

/** The Start button's own request. Browsers without Fetch Metadata still send `Origin` on a POST. */
function isStart(req: IncomingMessage, method: string): boolean {
	if (method !== "POST" || header(req, "x-wake-start") !== "1") return false;
	const site = header(req, "sec-fetch-site");
	if (site) return site === "same-origin";
	try {
		return new URL(header(req, "origin")).host === header(req, "host");
	} catch {
		return false;
	}
}

export function createWaker(deps: WakerDeps): Server {
	const pageAfter = deps.pageAfterMs ?? PAGE_AFTER_MS;
	const hold = deps.holdMs ?? HOLD_MS;
	const poll = deps.busyPollMs ?? 500;
	const max = deps.maxWaiting ?? 200;
	const perSecond = deps.maxPerSecond ?? 100;
	const waiting = new Map<string, number>();
	const rate = new Map<string, { second: number; count: number }>();
	/** A flood on a sleeping URL costs the waker a counter and nothing else. */
	const flooded = (name: string): boolean => {
		const second = Math.floor(Date.now() / 1000);
		const seen = rate.get(name);
		if (!seen || seen.second !== second) {
			rate.set(name, { second, count: 1 });
			return false;
		}
		return ++seen.count > perSecond;
	};

	const answer = async (req: IncomingMessage, res: ServerResponse) => {
		const slot = header(req, "x-neo-wake");
		const target = slot ? deps.target(slot) : null;
		const url = req.url ?? "";
		if (!target || !url.startsWith(`${WAKE_PREFIX}/`))
			return send(res, 404, { "Content-Type": "text/plain" }, "Not found\n");
		const path = url.slice(WAKE_PREFIX.length).split("?")[0] as string;
		const method = header(req, "x-neo-wake-method");
		const { sleeper } = target;
		const proceed = () => send(res, 200, { [WAKE_PROCEED_HEADER]: "1" });
		const state = sleeper.record.state;

		if (path === WAKE_STATUS_PATH)
			return send(
				res,
				200,
				{ "Content-Type": "application/json" },
				JSON.stringify({
					wake: true,
					state,
					failed: state === "asleep" && sleeper.record.lastError !== null,
				}),
			);
		// the swap back is on its way: the app answers for itself
		if (state === "awake" || state === "stopped") return proceed();
		if (path === "/robots.txt")
			return send(
				res,
				200,
				{ "Content-Type": "text/plain" },
				"User-agent: *\nDisallow: /\n",
			);
		if (path.startsWith("/.well-known/")) return send(res, 404);
		if (
			path === "/favicon.ico" ||
			target.ignore.includes(path) ||
			header(req, "sec-purpose").startsWith("prefetch")
		)
			return send(res, 204);

		if (flooded(`${target.name}|${tierOf(req)}`))
			return send(
				res,
				503,
				{ "Content-Type": "text/plain", "Retry-After": "5" },
				PLAIN,
			);
		const navigation = isNavigation(req, method);
		const tier = tierOf(req);
		const unavailable = (retryAfter = 10) =>
			navigation
				? page(
						res,
						{
							code: "503",
							title: "Application unavailable",
							line: "It is not running right now.",
							next: "Please try again later.",
						},
						tier,
						"",
						undefined,
						retryAfter,
					)
				: send(
						res,
						503,
						{
							"Content-Type": "text/plain",
							"Retry-After": String(retryAfter),
						},
						PLAIN,
					);

		if (path === WAKE_START_PATH) {
			if (target.policy !== "click" || !isStart(req, method))
				return send(res, 404);
			const demand = sleeper.demand(slot, tier);
			return demand === "limited"
				? send(res, 503, { "Retry-After": "300" })
				: send(res, 202);
		}
		if (
			target.policy === "never" ||
			(target.policy === "browser" && !navigation)
		)
			return unavailable(30);
		if (target.policy === "click" && state !== "waking") {
			if (!navigation) return unavailable();
			return page(
				res,
				{
					code: "Asleep",
					title: isPublic(tier)
						? "The application is asleep"
						: `${target.name} is asleep`,
					line: "It was stopped while nobody used it.",
					next: "Start it to continue.",
				},
				tier,
				BUTTON,
				START_SCRIPT,
			);
		}

		const held = waiting.get(target.name) ?? 0;
		if (held >= max) return unavailable();
		waiting.set(target.name, held + 1);
		const gone = new AbortController();
		res.once("close", () => gone.abort());
		try {
			const start = Date.now();
			const until = start + (navigation ? Math.min(pageAfter, hold) : hold);
			const late = () => {
				if (navigation) return waitingPage(res, target, tier);
				// a websocket client reconnects at once, and by then goes straight to the app
				return unavailable(header(req, "x-neo-wake-upgrade") ? 2 : 10);
			};
			while (!gone.signal.aborted) {
				const demand = sleeper.demand(slot, tier);
				if (demand === "awake") return proceed();
				if (demand === "limited") return unavailable(300);
				const left = until - Date.now();
				if (left <= 0) return late();
				const timer = new AbortController();
				const signal = AbortSignal.any([gone.signal, timer.signal]);
				const outcome = await Promise.race([
					demand === "busy"
						? delay(Math.min(poll, left), "again", { signal })
						: demand,
					delay(left, "late", { signal }),
				]).finally(() => timer.abort());
				if (outcome === true) return proceed();
				if (outcome === "late") return late();
				// cancelled by somebody's action rather than failed: ask again
				if (outcome === false) {
					if (sleeper.record.lastError !== null)
						return navigation ? failedPage(res, target, tier) : unavailable(30);
					await delay(poll, undefined, { signal: gone.signal });
				}
			}
		} catch {
			// the client went away
		} finally {
			waiting.set(target.name, (waiting.get(target.name) ?? 1) - 1);
		}
	};

	return createServer((req, res) => {
		req.resume();
		void answer(req, res).catch(() => send(res, 503));
	});
}
