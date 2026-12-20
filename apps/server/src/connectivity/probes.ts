import { execFile } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { connect as netConnect } from "node:net";
import { performance } from "node:perf_hooks";
import { isStrictIpv4, NeoError } from "@neo/shared";
import { type ProbeNetContext, resolveProbeHost } from "./policy.js";

// The probes of the connectivity monitor. Each one answers with a `ProbeResult` and never throws: a probe that cannot run is a
// failed probe with a plain reason. No probe returns anything the far side sent (no body, no header), only whether it
// answered and how long it took. Names are resolved here, every address is checked by `policy.ts`, and the connection goes to
// the checked address.

export type ProbeError =
	| "timeout"
	| "refused"
	| "unreachable"
	| "dns"
	| "tls"
	| "http"
	| "policy"
	| "failed";

/** `off`: the check does not apply on this host (no tunnel, no Tailscale, no NAS share). */
export interface ProbeResult {
	outcome: "ok" | "fail" | "off";
	latencyMs: number | null;
	/** `tcp` when a ping target was answered by TCP connects because neo cannot send ICMP. */
	via: "icmp" | "tcp" | null;
	error: ProbeError | null;
	/** One plain line for the owner; never text from the far side. */
	detail: string | null;
}

export const ok = (
	latencyMs: number | null,
	via: ProbeResult["via"] = null,
	detail: string | null = null,
): ProbeResult => ({ outcome: "ok", latencyMs, via, error: null, detail });

export const fail = (
	error: ProbeError,
	detail: string,
	via: ProbeResult["via"] = null,
): ProbeResult => ({ outcome: "fail", latencyMs: null, via, error, detail });

export const off = (detail: string): ProbeResult => ({
	outcome: "off",
	latencyMs: null,
	via: null,
	error: null,
	detail,
});

// ---- the primitives (replaced in tests) ----

export type ConnectOutcome =
	| { ok: true; ms: number }
	| { ok: false; error: "timeout" | "refused" | "unreachable"; ms: number };

export type Now = () => number;

/** One TCP connect to an address that has already passed the policy. The socket is closed at once. */
export function tcpConnect(
	ip: string,
	port: number,
	timeoutMs: number,
	now: Now = () => performance.now(),
): Promise<ConnectOutcome> {
	return new Promise((resolve) => {
		const started = now();
		let done = false;
		const socket = netConnect({ host: ip, port });
		const finish = (result: ConnectOutcome) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		};
		const timer = setTimeout(
			() => finish({ ok: false, error: "timeout", ms: now() - started }),
			timeoutMs,
		);
		socket.once("connect", () => finish({ ok: true, ms: now() - started }));
		socket.once("error", (error: NodeJS.ErrnoException) =>
			finish({
				ok: false,
				error:
					error.code === "ECONNREFUSED"
						? "refused"
						: error.code === "ETIMEDOUT"
							? "timeout"
							: "unreachable",
				ms: now() - started,
			}),
		);
	});
}

export interface HttpsAsk {
	ip: string;
	port: number;
	/** The host name of the URL: Host header and the name the certificate must match (omitted for an IPv4 literal). */
	hostname: string;
	path: string;
	timeoutMs: number;
}

/** A failed https request; `error` and the plain line travel to the owner. */
export class ProbeFailure extends Error {
	constructor(
		readonly error: ProbeError,
		message: string,
	) {
		super(message);
	}
}

/**
 * One HEAD request to a checked address with the certificate verified against the URL's host name. Redirects are not followed
 * and the answer is dropped as soon as its status line is in: only the status code and the time leave this function.
 */
export function httpsHead(
	ask: HttpsAsk,
	now: Now = () => performance.now(),
): Promise<{ status: number; ms: number }> {
	return new Promise((resolve, reject) => {
		const started = now();
		const literal = isStrictIpv4(ask.hostname);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), ask.timeoutMs);
		const done = (settle: () => void) => {
			clearTimeout(timer);
			settle();
		};
		const req = httpsRequest(
			{
				host: ask.ip,
				port: ask.port,
				method: "HEAD",
				path: ask.path,
				...(literal ? {} : { servername: ask.hostname }),
				headers: {
					host: ask.port === 443 ? ask.hostname : `${ask.hostname}:${ask.port}`,
					"user-agent": "neo-connectivity",
					connection: "close",
				},
				agent: false,
				rejectUnauthorized: true,
				signal: controller.signal,
			},
			(res) => {
				const status = res.statusCode ?? 0;
				res.destroy();
				done(() => resolve({ status, ms: now() - started }));
			},
		);
		req.once("error", (error: NodeJS.ErrnoException) => {
			done(() => {
				if (controller.signal.aborted)
					return reject(new ProbeFailure("timeout", "No answer in time"));
				if (error.code === "ECONNREFUSED")
					return reject(
						new ProbeFailure("refused", "The connection was refused"),
					);
				if (
					error.code?.startsWith("ERR_TLS") ||
					error.code?.startsWith("CERT_") ||
					error.code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
					error.code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
					error.code === "SELF_SIGNED_CERT_IN_CHAIN" ||
					error.code === "ERR_SSL_WRONG_VERSION_NUMBER" ||
					/certificate|tls|ssl/i.test(error.message)
				)
					return reject(
						new ProbeFailure("tls", "The certificate was not accepted"),
					);
				reject(
					new ProbeFailure("unreachable", "The server could not be reached"),
				);
			});
		});
		req.end();
	});
}

/** One lookup of an A record at `server` (null: the host's own resolver). Resolves with the time it took. */
export async function dnsAsk(
	server: string | null,
	name: string,
	timeoutMs: number,
	now: Now = () => performance.now(),
): Promise<{ ms: number }> {
	const resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
	if (server) resolver.setServers([server]);
	const started = now();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const answers = await Promise.race([
			resolver.resolve4(name),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new ProbeFailure("timeout", "No answer in time")),
					timeoutMs + 200,
				);
			}),
		]);
		if (answers.length === 0)
			throw new ProbeFailure("dns", "The resolver gave no address");
		return { ms: now() - started };
	} catch (error) {
		if (error instanceof ProbeFailure) throw error;
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ETIMEOUT" || code === "ETIMEDOUT")
			throw new ProbeFailure("timeout", "No answer in time");
		if (code === "ENOTFOUND" || code === "ENODATA")
			throw new ProbeFailure("dns", "The resolver does not know that name");
		throw new ProbeFailure("unreachable", "The resolver could not be reached");
	} finally {
		clearTimeout(timer);
		resolver.cancel();
	}
}

export type PingOutcome =
	| { kind: "reply"; ms: number }
	| { kind: "noreply" }
	| { kind: "unavailable"; why: string };

export type PingExec = (
	file: string,
	args: string[],
	timeoutMs: number,
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

const runPing: PingExec = (file, args, timeoutMs) =>
	new Promise((resolve, reject) => {
		execFile(
			file,
			args,
			{ encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 },
			(error, stdout, stderr) => {
				if (!error) return resolve({ code: 0, stdout, stderr });
				const failure = error as NodeJS.ErrnoException & {
					killed?: boolean;
				};
				if (typeof failure.code === "number")
					return resolve({ code: failure.code, stdout, stderr });
				reject(error);
			},
		);
	});

export const PING_BIN = "/usr/bin/ping";

/**
 * One echo request with the system `ping`: `ping -c 1 -n -W <seconds> <IPv4>`. The address is an IPv4 literal that passed the
 * policy, so it cannot be read as an option; nothing else is client text. Exit 0 is a reply, 1 is no reply, anything else
 * (no permission for an ICMP socket, a missing binary) says neo cannot ping from here.
 */
export async function ping(
	ip: string,
	timeoutMs: number,
	exec: PingExec = runPing,
	bin: string = PING_BIN,
	now: Now = () => performance.now(),
): Promise<PingOutcome> {
	if (!isStrictIpv4(ip))
		return { kind: "unavailable", why: "not an IPv4 address" };
	const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
	const started = now();
	let result: Awaited<ReturnType<PingExec>>;
	try {
		result = await exec(
			bin,
			["-c", "1", "-n", "-W", String(seconds), ip],
			timeoutMs + 1500,
		);
	} catch {
		return { kind: "unavailable", why: "ping could not be started" };
	}
	if (result.code === 0) {
		const time = /time[=<]([0-9]+(?:\.[0-9]+)?) ?ms/.exec(result.stdout)?.[1];
		return { kind: "reply", ms: time ? Number(time) : now() - started };
	}
	if (result.code === 1) return { kind: "noreply" };
	return { kind: "unavailable", why: "ping is not allowed to send" };
}

// ---- the prober ----

/** What a target is probed with, for every kind except `builtin` (see builtins.ts). */
export interface ProbeTarget {
	kind: "icmp" | "tcp" | "https" | "dns";
	host: string | null;
	port: number | null;
	url: string | null;
	/** https: the one status that counts as up; null: any answer below 500. */
	expectStatus?: number | null;
	query: string | null;
	timeoutMs: number;
}

export interface ProberDeps {
	net: ProbeNetContext;
	resolve4?: (name: string) => Promise<string[]>;
	connect?: typeof tcpConnect;
	https?: typeof httpsHead;
	dns?: typeof dnsAsk;
	ping?: (ip: string, timeoutMs: number) => Promise<PingOutcome>;
	/** Monotonic ms. */
	now?: Now;
	/** Wall clock for the ping availability cache. */
	clock?: () => number;
}

/**
 * Ports a ping target on a local network is tried on when neo cannot send ICMP; a refused connection proves the host is up.
 * A public address is tried on 443 only and only an accepted connection counts: a router that rewrites port 53 or rejects
 * with its own reset answers for any address, so a refusal says nothing about the internet.
 */
export const FALLBACK_PORTS = [443, 53, 80] as const;
export const PUBLIC_FALLBACK_PORTS = [443] as const;

/** 10/8, 172.16/12, 192.168/16 and 100.64/10 (Tailscale and carrier NAT): addresses a device on this side of the uplink can own. */
export function isLocalAddress(ip: string): boolean {
	const [a = 0, b = 0] = ip.split(".").map(Number);
	return (
		a === 10 ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 100 && b >= 64 && b <= 127)
	);
}
/** How long neo trusts "ping does not work here" before it tries again. */
const PING_RETRY_MS = 10 * 60_000;

export class Prober {
	private pingBrokenUntil = 0;

	constructor(private readonly d: ProberDeps) {}

	private get now(): Now {
		return this.d.now ?? (() => performance.now());
	}

	private async addressesOf(host: string): Promise<string[] | ProbeResult> {
		try {
			return await resolveProbeHost(host, this.d.net, {
				resolve4: this.d.resolve4,
			});
		} catch (error) {
			if (error instanceof NeoError && error.code === "UNAVAILABLE")
				return fail("dns", "That name does not resolve");
			return fail(
				"policy",
				error instanceof NeoError
					? error.message
					: "That address is not allowed",
			);
		}
	}

	async probe(target: ProbeTarget): Promise<ProbeResult> {
		try {
			switch (target.kind) {
				case "tcp":
					return await this.tcp(target);
				case "icmp":
					return await this.icmp(target.host, target.timeoutMs);
				case "https":
					return await this.https(target);
				case "dns":
					return await this.dns(target);
			}
		} catch (error) {
			if (error instanceof ProbeFailure)
				return fail(error.error, error.message);
			return fail("failed", "The check could not run");
		}
	}

	private async tcp(target: ProbeTarget): Promise<ProbeResult> {
		if (!target.host || !target.port)
			return fail("failed", "No address to check");
		const addresses = await this.addressesOf(target.host);
		if (!Array.isArray(addresses)) return addresses;
		const connect = this.d.connect ?? tcpConnect;
		const r = await connect(
			addresses[0] as string,
			target.port,
			target.timeoutMs,
			this.now,
		);
		if (r.ok) return ok(r.ms);
		return fail(r.error, TCP_TEXT[r.error]);
	}

	/** Also the probe of the builtin `gateway`. */
	async icmp(host: string | null, timeoutMs: number): Promise<ProbeResult> {
		if (!host) return fail("failed", "No address to check");
		const addresses = await this.addressesOf(host);
		if (!Array.isArray(addresses)) return addresses;
		const ip = addresses[0] as string;
		const clock = this.d.clock ?? Date.now;
		if (clock() >= this.pingBrokenUntil) {
			const doPing =
				this.d.ping ??
				((address: string, ms: number) =>
					ping(address, ms, undefined, undefined, this.now));
			const r = await doPing(ip, timeoutMs);
			if (r.kind === "reply") return ok(r.ms, "icmp");
			if (r.kind === "noreply")
				return fail("timeout", "No answer to a ping", "icmp");
			this.pingBrokenUntil = clock() + PING_RETRY_MS;
		}
		return this.tcpFallback(ip, timeoutMs);
	}

	/** The ping target answered over TCP: the first connect that succeeds or is refused (the host is up either way) wins. */
	private async tcpFallback(
		ip: string,
		timeoutMs: number,
	): Promise<ProbeResult> {
		const connect = this.d.connect ?? tcpConnect;
		const local = isLocalAddress(ip);
		const ports = local ? FALLBACK_PORTS : PUBLIC_FALLBACK_PORTS;
		const outcomes = await Promise.all(
			ports.map((port) => connect(ip, port, timeoutMs, this.now)),
		);
		const answered = outcomes.filter(
			(o) => o.ok || (local && o.error === "refused"),
		);
		if (answered.length > 0)
			return ok(Math.min(...answered.map((o) => o.ms)), "tcp");
		const unreachable = outcomes.every(
			(o) => !o.ok && o.error === "unreachable",
		);
		return unreachable
			? fail("unreachable", "The host cannot be reached", "tcp")
			: fail("timeout", "No answer in time", "tcp");
	}

	private async https(target: ProbeTarget): Promise<ProbeResult> {
		if (!target.url) return fail("failed", "No web address to check");
		const url = new URL(target.url);
		const addresses = await this.addressesOf(url.hostname.toLowerCase());
		if (!Array.isArray(addresses)) return addresses;
		const ask = this.d.https ?? httpsHead;
		const r = await ask(
			{
				ip: addresses[0] as string,
				port: url.port ? Number(url.port) : 443,
				hostname: url.hostname.toLowerCase(),
				path: `${url.pathname || "/"}${url.search}`,
				timeoutMs: target.timeoutMs,
			},
			this.now,
		);
		const expected = target.expectStatus ?? null;
		if (expected !== null)
			return r.status === expected
				? ok(r.ms)
				: fail("http", `The server answered ${r.status}, not ${expected}`);
		return r.status < 500
			? ok(r.ms)
			: fail("http", `The server answered ${r.status}`);
	}

	private async dns(target: ProbeTarget): Promise<ProbeResult> {
		if (!target.query) return fail("failed", "No name to look up");
		let server: string | null = null;
		if (target.host) {
			const addresses = await this.addressesOf(target.host);
			if (!Array.isArray(addresses)) return addresses;
			server = addresses[0] as string;
		}
		const ask = this.d.dns ?? dnsAsk;
		const r = await ask(server, target.query, target.timeoutMs, this.now);
		return ok(r.ms);
	}

	/** A plain TCP reach used by builtins (the NAS): same policy and the same outcome shape. */
	async tcpReach(
		host: string,
		port: number,
		timeoutMs: number,
	): Promise<ProbeResult> {
		return this.tcp({
			kind: "tcp",
			host,
			port,
			url: null,
			query: null,
			timeoutMs,
		});
	}
}

const TCP_TEXT: Record<"timeout" | "refused" | "unreachable", string> = {
	timeout: "No answer in time",
	refused: "The connection was refused",
	unreachable: "The host cannot be reached",
};
