import { type Result, run, runAsync, sh } from "./helpers.js";

// A signed-in caller of the RUNNING neo.service on the dev target, for the real-host tests that go through the HTTP API
// (the way the web app does): tRPC over curl inside the container, with the session cookie and CSRF token.

export const ORIGIN = "http://localhost:8080";
export const SETUP_URL = /http:\/\/\S+\/setup\?token=([A-Za-z0-9_-]+)/;
export const sleep = (ms: number) =>
	new Promise((resolve) => setTimeout(resolve, ms));

export interface TrpcAnswer {
	result?: { data: Record<string, unknown> };
	error?: { message: string; data?: { code?: string; neoCode?: string } };
}

export async function waitFor<T>(
	what: string,
	probe: () => T | null | false | undefined,
	timeoutMs: number,
	everyMs = 500,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await sleep(everyMs);
	}
}

/** `neo device approve` exits with this when no sign-in waits for an approval (apps/server/src/cli/exit.ts, EXIT.nothing). */
const NOTHING_WAITING = 3;
/**
 * The CLI is tried again while nothing waits yet, and while the running service holds the database for longer than the CLI's own
 * 5 s busy timeout ("database is locked"): the first sign-in on a service that has just started shares the disk with the installer
 * and the first scans, and on a runner that took more than 5 s once.
 */
const approveIsTransient = (r: Result) =>
	r.status === NOTHING_WAITING ||
	/database is locked/i.test(`${r.out}${r.err}`);
const approveError = (r: Result) =>
	new Error(
		`neo device approve ${r.status === NOTHING_WAITING ? "found nothing waiting" : `failed (exit ${r.status})`}: ${r.out}${r.err}`.trim(),
	);

/**
 * What the owner does on the NUC for a device that waits for its approval: `neo device approve` (root's way to run the CLI, installed
 * by the release) inside the dev target. A device the server does not know yet waits for it after the password (docs/superpowers/specs/
 * sign-in-per-network-as-built.md), and every curl login of these tests is such a device. The approval row exists as soon as
 * `auth.login` answered, but the CLI is asked for up to `timeoutSeconds` anyway: it is tried again only while it says that nothing waits
 * (exit 3) or that the database is locked, any other failure throws at once. Synchronous: it freezes the event loop of the test process, so it is not for a test that
 * hosts a proxy for a browser (use `approveWaitingDeviceAsync`).
 */
export function approveWaitingDevice(timeoutSeconds = 20): string {
	const deadline = Date.now() + timeoutSeconds * 1000;
	for (;;) {
		const r = run(["neo", "device", "approve"], undefined, 60_000);
		if (r.status === 0) return r.out.trim();
		if (!approveIsTransient(r) || Date.now() > deadline) throw approveError(r);
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
	}
}

/** `approveWaitingDevice` for a test whose own event loop has work to do while it polls (the proxy tunnel of a browser). */
export async function approveWaitingDeviceAsync(
	timeoutSeconds = 20,
): Promise<string> {
	const deadline = Date.now() + timeoutSeconds * 1000;
	for (;;) {
		const r = await runAsync(["neo", "device", "approve"], undefined, 60_000);
		if (r.status === 0) return r.out.trim();
		if (!approveIsTransient(r) || Date.now() > deadline) throw approveError(r);
		await sleep(250);
	}
}

/** One tRPC call of a sign-in: `path` is the procedure (`auth.login`), a body makes it a POST, `cookie` the session to send. */
export type LoginSend = (
	path: string,
	body?: unknown,
	cookie?: string,
) => { text: string; headers: string; err?: string };

const sendWithCurl: LoginSend = (path, body, cookie) => {
	const r = run([
		"curl",
		"-sS",
		"--max-time",
		"60",
		"-i",
		...(body === undefined
			? []
			: [
					"-X",
					"POST",
					"-H",
					"content-type: application/json",
					"-d",
					JSON.stringify(body),
				]),
		"-H",
		`origin: ${ORIGIN}`,
		...(cookie ? ["-H", `cookie: ${cookie}`] : []),
		`http://127.0.0.1:8080/trpc/${path}`,
	]);
	const at = r.out.indexOf("\r\n\r\n");
	return {
		headers: at < 0 ? "" : r.out.slice(0, at),
		text: at < 0 ? r.out : r.out.slice(at + 4),
		err: r.err,
	};
};

/**
 * Signs in from a device the server does not know, as the web app does: password, the NUC's approval (`approveWaitingDevice`), one
 * `auth.approval` call that brings the session cookie (the approval is committed when the CLI returns), and `auth.me` for the CSRF
 * token. A new device must wait for the approval (the default policy of every network these tests sign in from), so an answer with a
 * session at once fails the test; `expectApproval: false` is for a release from before sign-in per network (upgrade-from-main's
 * earlier release), which has no device approval and answers with a session at once. Plain port inside the
 * target by default; `send` and `cookieName` (`__Host-neo_session` behind Caddy) sign in through another transport, as the panel tests
 * do. Returns the cookie (`neo_session=...`), the CSRF token and the whole `Set-Cookie` value of the session cookie.
 * This is the login of the real-host tests on the plain port and behind Caddy; the Chromium test types the password into the page itself
 * and cloudflared.test.ts signs in through the tunnel (the Internet network), where the approval is not the NUC's button.
 */
export function loginOnTarget(
	password: string,
	opts: {
		send?: LoginSend;
		cookieName?: string;
		expectApproval?: boolean;
	} = {},
): { cookie: string; csrf: string; setCookie: string } {
	const send = opts.send ?? sendWithCurl;
	const cookieName = opts.cookieName ?? "neo_session";
	const sessionOf = (answer: { headers: string }) =>
		new RegExp(`set-cookie: (${cookieName}=[^\\r\\n]*)`, "i").exec(
			answer.headers,
		)?.[1] ?? "";
	const csrfOf = (text: string) =>
		/"csrfToken":"([^"]+)"/.exec(text)?.[1] ?? "";
	const login = send("auth.login", { password });
	const direct = sessionOf(login);
	if (direct) {
		if (opts.expectApproval !== false)
			throw new Error(
				`a new device was let in without waiting for its approval: ${login.text}`,
			);
		return {
			cookie: direct.split(";")[0],
			csrf: csrfOf(login.text),
			setCookie: direct,
		};
	}
	const challenge = login.text.includes('"kind":"approval"')
		? /"challenge":"([^"]+)"/.exec(login.text)?.[1]
		: undefined;
	if (!challenge)
		throw new Error(`login failed: ${login.text}${login.err ?? ""}`);
	approveWaitingDevice();
	const done = send("auth.approval", { challenge });
	const setCookie = sessionOf(done);
	if (!setCookie)
		throw new Error(`login was not approved: ${done.text}${done.err ?? ""}`);
	const cookie = setCookie.split(";")[0];
	const me = send("auth.me", undefined, cookie);
	const csrf = csrfOf(me.text);
	if (!csrf)
		throw new Error(`login has no CSRF token: ${me.text}${me.err ?? ""}`);
	return { cookie, csrf, setCookie };
}

export class Api {
	cookie = "";
	csrf = "";
	private ops = 0;

	curl(args: string[], timeoutSeconds = 60) {
		return run(["curl", "-sS", "--max-time", String(timeoutSeconds), ...args]);
	}

	/** A fresh operation id for the mutations that carry one. */
	opId(): string {
		this.ops += 1;
		return `00000000-0000-4000-8000-${String(this.ops).padStart(12, "0")}`;
	}

	post(path: string, body: unknown, withSession = true): string {
		return this.curl([
			"-i",
			"-X",
			"POST",
			"-H",
			"content-type: application/json",
			"-H",
			`origin: ${ORIGIN}`,
			...(withSession
				? ["-H", `cookie: ${this.cookie}`, "-H", `x-neo-csrf: ${this.csrf}`]
				: []),
			"-d",
			JSON.stringify(body),
			`http://127.0.0.1:8080/trpc/${path}`,
		]).out;
	}

	mutate(path: string, body: unknown, timeoutSeconds = 60): TrpcAnswer {
		const r = this.curl(
			[
				"-X",
				"POST",
				"-H",
				"content-type: application/json",
				"-H",
				`origin: ${ORIGIN}`,
				"-H",
				`cookie: ${this.cookie}`,
				"-H",
				`x-neo-csrf: ${this.csrf}`,
				"-d",
				JSON.stringify(body),
				`http://127.0.0.1:8080/trpc/${path}`,
			],
			timeoutSeconds,
		);
		return JSON.parse(r.out) as TrpcAnswer;
	}

	/** A mutation that must succeed; returns its data. */
	do<T = Record<string, unknown>>(
		path: string,
		body: unknown,
		timeoutSeconds = 60,
	): T {
		const answer = this.mutate(path, body, timeoutSeconds);
		if (answer.error)
			throw new Error(`${path} failed: ${JSON.stringify(answer.error)}`);
		return answer.result?.data as T;
	}

	query<T>(path: string, input?: unknown): T {
		const r = this.curl([
			"-G",
			"-H",
			`cookie: ${this.cookie}`,
			...(input === undefined
				? []
				: ["--data-urlencode", `input=${JSON.stringify(input)}`]),
			`http://127.0.0.1:8080/trpc/${path}`,
		]);
		const answer = JSON.parse(r.out) as TrpcAnswer;
		if (answer.error)
			throw new Error(`${path} failed: ${JSON.stringify(answer.error)}`);
		return answer.result?.data as T;
	}

	/**
	 * `query` for a call that goes through a NAS share: a share that did not answer its status probe just now is UNAVAILABLE for that
	 * one call ("The NAS share nas is not answering"; the probe is killed after 5 s and the calls of a test on a runner took 8 to
	 * 28 s). Asked again until it answers, for `waitMs` at most; the failure then says what the shares looked like.
	 */
	queryOnShare<T>(path: string, input?: unknown, waitMs = 60_000): T {
		const deadline = Date.now() + waitMs;
		for (;;) {
			try {
				return this.query<T>(path, input);
			} catch (error) {
				if (!/is not answering/.test(String(error)) || Date.now() > deadline)
					throw new Error(
						`${String(error)}; shares: ${JSON.stringify(this.query("storage.mounts.list"))}`,
					);
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
			}
		}
	}

	/** Sets the owner up from the installer's setup link and signs in. */
	signIn(
		installerOutput: string,
		password: string,
		opts: { expectApproval?: boolean } = {},
	): void {
		const token = SETUP_URL.exec(installerOutput)?.[1] ?? "";
		if (!token) throw new Error("no setup link in the installer output");
		const setup = this.post("auth.setup", { token, password }, false);
		if (!setup.includes('"ok":true')) throw new Error(`auth.setup: ${setup}`);
		this.login(password, opts);
	}

	/** `expectApproval: false` is for a release from before sign-in per network (see loginOnTarget). */
	login(password: string, opts: { expectApproval?: boolean } = {}): void {
		({ cookie: this.cookie, csrf: this.csrf } = loginOnTarget(password, opts));
	}

	/**
	 * Counts `cidrs` as the LAN besides the ones the server knows (Settings > Access > extra LAN ranges): a client in a network the
	 * container does not have as its own is the Internet to the server, where nobody can sign in with a password alone. Saving the
	 * policy is a critical call, so this confirms with the password first. Needs a signed-in session on the LAN (loopback is).
	 */
	addLanRanges(password: string, cidrs: string[]): void {
		const { policy } = this.query<{
			policy: { extraLan: string[] } & Record<string, unknown>;
		}>("access.policy");
		this.do("auth.confirm", { password });
		this.do("access.save", {
			policy: {
				...policy,
				extraLan: [...new Set([...policy.extraLan, ...cidrs])],
			},
		});
	}

	async waitHealthy(timeoutMs = 60_000): Promise<void> {
		await waitFor(
			"neo to answer",
			() =>
				run([
					"curl",
					"-fsS",
					"-o",
					"/dev/null",
					"http://127.0.0.1:8080/healthz",
				]).status === 0,
			timeoutMs,
		);
	}

	/** Waits until a job is no longer queued or running; returns its final view. */
	async job(
		jobId: string,
		timeoutMs: number,
	): Promise<{
		state: string;
		message: string;
		steps: { label: string; state: string }[];
		result: Record<string, unknown> | null;
	}> {
		return waitFor(
			`job ${jobId}`,
			() => {
				const job = this.query<{
					state: string;
					message: string;
					steps: { label: string; state: string }[];
					result: Record<string, unknown> | null;
				}>("jobs.get", { id: jobId });
				return job.state === "running" || job.state === "queued" ? null : job;
			},
			timeoutMs,
			1000,
		);
	}
}

/** Edits one `KEY=value` line of /etc/neo/neo.env (adds it when missing); does not restart neo. */
export function setEnv(key: string, value: string): void {
	sh(
		`grep -q '^${key}=' /etc/neo/neo.env && sed -i 's|^${key}=.*|${key}=${value}|' /etc/neo/neo.env || echo '${key}=${value}' >> /etc/neo/neo.env`,
	);
}
