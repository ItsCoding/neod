import { existsSync } from "node:fs";
import { connect } from "node:net";
import type { RunScriptOptions, Tunnel } from "@neo/host";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventHub, type EventLimits, type ExtraForward } from "./events.js";
import {
	CHECK_SCRIPT,
	PREP_APPROVE_SCRIPT,
	PREP_BRIDGE_SCRIPT,
	PREP_SCRIPT,
	SPOOL_SCRIPT,
} from "./events-socket.js";
import type { SpoolEvent } from "./plugin/spool.js";
import type { Timers } from "./service.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const REMOTE = "/tmp/cv-home/.local/state/neo/claude/events.sock";
const uuid = (i: number) =>
	`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

/** Manual timers: `run(ms)` moves the clock and fires what is due, letting promises and real socket I/O settle between callbacks. */
function fakeTimers() {
	let now = 0;
	let nextId = 1;
	const pending = new Map<number, { at: number; fn: () => void }>();
	const settle = async () => {
		for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
	};
	const timers: Timers = {
		setTimeout(fn, ms) {
			const id = nextId++;
			pending.set(id, { at: now + ms, fn });
			return id;
		},
		clearTimeout(handle) {
			pending.delete(handle as number);
		},
	};
	return {
		timers,
		get pending() {
			return pending.size;
		},
		settle,
		async run(ms: number) {
			const target = now + ms;
			for (;;) {
				const due = [...pending.entries()]
					.filter(([, t]) => t.at <= target)
					.sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				pending.delete(due[0]);
				now = due[1].at;
				due[1].fn();
				await settle();
			}
			now = target;
			await settle();
		},
	};
}

const eventLine = (
	event: string,
	session: string,
	at: number,
	extra: Record<string, unknown> = {},
) => JSON.stringify({ v: 1, at, event, session, ...extra });

function writeLine(path: string, line: string): Promise<void> {
	return new Promise((resolve) => {
		const c = connect(path);
		// neo answers `ok`; it has to be read or the socket never closes
		c.resume();
		c.on("error", () => resolve());
		c.on("close", () => resolve());
		c.on("connect", () => c.end(`${line}\n`));
	});
}

/** What neo answers to one line on the socket: `ok`, `no` or nothing. */
function askLine(path: string, line: string): Promise<string> {
	return new Promise((resolve) => {
		const c = connect(path);
		let got = "";
		c.on("data", (d) => {
			got += d;
		});
		c.on("error", () => resolve(got));
		c.on("close", () => resolve(got));
		c.on("connect", () => c.end(`${line}\n`));
	});
}

function setup(
	options: {
		pingWorks?: boolean;
		prep?: string;
		forwarding?: boolean;
		limits?: Partial<EventLimits>;
		socketDir?: string;
		verify?: (target: string) => Promise<boolean>;
		now?: () => number;
		forwards?: (target: string) => Promise<ExtraForward[]>;
	} = {},
) {
	const t = fakeTimers();
	const calls: RunScriptOptions[] = [];
	const spool: string[] = [];
	const tunnels: Array<{
		options: { target: string; remoteSocket: string; localSocket: string };
		close: ReturnType<typeof vi.fn>;
		exit(): void;
	}> = [];
	let pingWorks = options.pingWorks ?? true;
	let checkCode = 0;
	let gate: Promise<void> | null = null;
	const driver = {
		runScript: vi.fn(async (o: RunScriptOptions) => {
			calls.push(o);
			if (o.script === PREP_BRIDGE_SCRIPT || o.script === PREP_APPROVE_SCRIPT)
				return { code: 0, stdout: "home /tmp/cv-home\n", stderr: "" };
			if (o.script === PREP_SCRIPT)
				return {
					code: 0,
					stdout: options.prep ?? "home /tmp/cv-home\n",
					stderr: "",
				};
			if (o.script === CHECK_SCRIPT) {
				const local = tunnels
					.filter((x) => x.options.remoteSocket.endsWith("/events.sock"))
					.at(-1)?.options.localSocket;
				if (gate) await gate;
				if (pingWorks && local)
					await writeLine(local, JSON.stringify({ v: 1, ping: o.args?.[0] }));
				return { code: checkCode, stdout: "", stderr: "" };
			}
			if (o.script === SPOOL_SCRIPT)
				return { code: 0, stdout: spool.splice(0).join(""), stderr: "" };
			throw new Error("unexpected script");
		}),
		...(options.forwarding === false
			? {}
			: {
					openReverseTunnel: vi.fn(
						async (opts: {
							target: string;
							remoteSocket: string;
							localSocket: string;
						}): Promise<Tunnel> => {
							const exits: Array<
								(code: number | null, stderr: string) => void
							> = [];
							const close = vi.fn(() => {});
							const tunnel: Tunnel = {
								close,
								onExit: (cb) => exits.push(cb),
								stderr: () => "",
							};
							tunnels.push({
								options: opts,
								close,
								exit: () => {
									for (const cb of exits) cb(255, "gone");
								},
							});
							return tunnel;
						},
					),
				}),
	};
	let n = 0;
	const hub = new EventHub({
		driver: () => driver,
		timers: t.timers,
		random: () => `nonce${String(++n).padStart(11, "0")}`,
		verify: options.verify ?? (async () => true),
		...(options.now ? { now: options.now } : {}),
		...(options.forwards ? { forwards: options.forwards } : {}),
		...(options.limits ? { limits: options.limits } : {}),
		...(options.socketDir ? { socketDir: options.socketDir } : {}),
	});
	return {
		t,
		hub,
		driver,
		calls,
		spool,
		tunnels,
		setPing(v: boolean) {
			pingWorks = v;
		},
		/** What the check script exits with (4: no perl on the machine). */
		setCheckCode(code: number) {
			checkCode = code;
		},
		/** The checks that start from now on wait for `release()` before they answer. */
		holdChecks() {
			let release = () => {};
			gate = new Promise<void>((r) => {
				release = () => {
					gate = null;
					r();
				};
			});
			return release;
		},
		count: (script: string) => calls.filter((c) => c.script === script).length,
	};
}

let current: ReturnType<typeof setup> | undefined;
afterEach(async () => {
	await current?.hub.stop();
	current = undefined;
});
const make = (o: Parameters<typeof setup>[0] = {}) => {
	current = setup(o);
	return current;
};
const until = (check: () => boolean) =>
	vi.waitFor(() => expect(check()).toBe(true), {
		timeout: 5_000,
		interval: 10,
	});

describe("EventHub links", () => {
	it("opens one link per target on the first acquire and closes it on the last release", async () => {
		const s = make();
		const first = s.hub.acquire("host");
		const second = s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		await s.t.settle();
		expect(s.count(PREP_SCRIPT)).toBe(1);
		expect(s.tunnels).toHaveLength(1);
		expect(s.tunnels[0]?.options).toMatchObject({
			target: "host",
			remoteSocket: REMOTE,
		});
		first();
		expect(s.tunnels[0]?.close).not.toHaveBeenCalled();
		expect(s.hub.transport("host")).not.toBe("off");
		second();
		expect(s.tunnels[0]?.close).toHaveBeenCalled();
		expect(s.hub.transport("host")).toBe("off");
		expect(s.t.pending).toBe(0);
		// a release twice does nothing more
		second();
	});

	it("says socket only after the machine's ping came through", async () => {
		const s = make();
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		expect(s.hub.transport("host")).toBe("spool");
		await s.t.run(499);
		expect(s.count(CHECK_SCRIPT)).toBe(0);
		await s.t.run(1);
		expect(s.count(CHECK_SCRIPT)).toBe(1);
		await until(() => s.hub.transport("host") === "socket");
	});

	it("keeps spool when no ping ever comes, after all checks", async () => {
		const s = make({ pingWorks: false });
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		await s.t.run(500 + 1_500 + 3_000 + 10_000);
		expect(s.count(CHECK_SCRIPT)).toBe(3);
		expect(s.hub.transport("host")).toBe("spool");
	});

	it("drains the spool every 2 s without a socket and every 30 s with one", async () => {
		const spooled = make({ pingWorks: false });
		spooled.hub.acquire("host");
		await until(() => spooled.count(SPOOL_SCRIPT) === 1);
		await spooled.t.settle();
		await spooled.t.run(10_000);
		expect(spooled.count(SPOOL_SCRIPT)).toBe(6); // 1 at start + 5
		await spooled.hub.stop();

		const socketed = make();
		socketed.hub.acquire("host");
		await until(() => socketed.tunnels.length === 1);
		await socketed.t.run(500);
		await until(() => socketed.hub.transport("host") === "socket");
		const at = socketed.count(SPOOL_SCRIPT);
		await socketed.t.run(29_000);
		expect(socketed.count(SPOOL_SCRIPT)).toBe(at);
		await socketed.t.run(1_000);
		expect(socketed.count(SPOOL_SCRIPT)).toBe(at + 1);
	});

	it("drains the spool every 15 s while only the push loop holds the link, and every 2 s again once a chat does", async () => {
		const s = make({ pingWorks: false });
		const background = s.hub.acquire("host", { background: true });
		await until(() => s.count(SPOOL_SCRIPT) === 1);
		await s.t.settle();
		await s.t.run(30_000);
		expect(s.count(SPOOL_SCRIPT)).toBe(3); // 1 at start + 2
		const chat = s.hub.acquire("host");
		await s.t.settle();
		await s.t.run(10_000);
		expect(s.count(SPOOL_SCRIPT)).toBe(8);
		chat();
		background();
		await s.hub.stop();
	});

	it("folds events into a hook state per session and tells subscribers after the update", async () => {
		const s = make();
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		const seenByListener: Array<string | undefined> = [];
		s.hub.subscribe("host", (event) => {
			seenByListener.push(
				`${event.event}:${s.hub.hookState("host", event.session)?.status}`,
			);
		});
		await writeLine(
			s.tunnels[0]?.options.localSocket as string,
			eventLine("PermissionRequest", A, 100),
		);
		await until(() => seenByListener.length === 1);
		expect(seenByListener).toEqual(["PermissionRequest:waiting"]);
		expect(s.hub.hookState("host", A)?.status).toBe("waiting");
		expect(s.hub.seen("host").has(A)).toBe(true);
		expect(s.hub.hookState("host", B)).toBeUndefined();
	});

	it("drops an event older than the newest applied for its session", async () => {
		const s = make({ pingWorks: false });
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		const got: SpoolEvent[] = [];
		s.hub.subscribe("host", (e) => got.push(e));
		await writeLine(
			s.tunnels[0]?.options.localSocket as string,
			eventLine("Stop", A, 200),
		);
		await until(() => got.length === 1);
		// the spool drain delivers a line from before, later
		s.spool.push(`${eventLine("PreToolUse", A, 150, { tool: "Bash" })}\n`);
		await s.t.run(2_000);
		expect(got).toHaveLength(1);
		expect(s.hub.hookState("host", A)?.status).toBe("idle");
		// but it counts as heard from
		s.spool.push(`${eventLine("Stop", B, 10)}\n`);
		await s.t.run(2_000);
		expect(s.hub.seen("host").has(B)).toBe(true);
		// an event of the same second is applied
		s.spool.push(`${eventLine("PreToolUse", A, 200, { tool: "Bash" })}\n`);
		await s.t.run(2_000);
		expect(s.hub.hookState("host", A)?.status).toBe("busy");
	});

	it("reopens a forward that ended, backing off, and spools meanwhile", async () => {
		const s = make();
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		await s.t.run(500);
		await until(() => s.hub.transport("host") === "socket");
		s.tunnels[0]?.exit();
		expect(s.hub.transport("host")).toBe("spool");
		expect(s.tunnels[0]?.close).toHaveBeenCalled();
		await s.t.run(999);
		expect(s.tunnels).toHaveLength(1);
		await s.t.run(1);
		await until(() => s.tunnels.length === 2);
		// a ping came before: the backoff started from the first step, and this one has no ping yet
		s.setPing(false);
		s.tunnels[1]?.exit();
		await s.t.run(1_999);
		expect(s.tunnels).toHaveLength(2);
		await s.t.run(1);
		await until(() => s.tunnels.length === 3);
		expect(s.count(PREP_SCRIPT)).toBe(3);
		// a ping resets the backoff
		s.setPing(true);
		await s.t.run(500);
		await until(() => s.hub.transport("host") === "socket");
		s.tunnels[2]?.exit();
		await s.t.run(1_000);
		await until(() => s.tunnels.length === 4);
	});

	it("spools when the driver cannot forward or the home is not a socket path", async () => {
		const plain = make({ forwarding: false });
		plain.hub.acquire("host");
		await until(() => plain.count(SPOOL_SCRIPT) === 1);
		await plain.t.settle();
		expect(plain.hub.transport("host")).toBe("spool");
		expect(plain.count(PREP_SCRIPT)).toBe(0);
		await plain.hub.stop();

		const odd = make({ prep: "home /a b\n" });
		odd.hub.acquire("host");
		await until(() => odd.count(PREP_SCRIPT) >= 1);
		await odd.t.settle();
		expect(odd.hub.transport("host")).toBe("spool");
		expect(odd.tunnels).toHaveLength(0);
		await odd.t.run(5_000);
		expect(odd.hub.transport("host")).toBe("spool");
		expect(odd.tunnels).toHaveLength(0);
	});

	it("passes undefined as the driver target for the host and the machine name otherwise", async () => {
		const s = make();
		s.hub.acquire("host");
		s.hub.acquire("dev-box");
		await until(() => s.tunnels.length === 2);
		await s.t.run(500);
		const byTarget = (target: string | undefined, script: string) =>
			s.calls.filter((c) => c.script === script && c.target === target).length;
		expect(byTarget(undefined, PREP_SCRIPT)).toBe(1);
		expect(byTarget("dev-box", PREP_SCRIPT)).toBe(1);
		expect(byTarget(undefined, SPOOL_SCRIPT)).toBeGreaterThanOrEqual(1);
		expect(byTarget("dev-box", SPOOL_SCRIPT)).toBeGreaterThanOrEqual(1);
		expect(s.calls.some((c) => c.target === "host")).toBe(false);
		expect(s.tunnels.map((t) => t.options.target).sort()).toEqual([
			"dev-box",
			"host",
		]);
		// each link has its own socket
		expect(new Set(s.tunnels.map((t) => t.options.localSocket)).size).toBe(2);
	});

	it("keeps at most 256 states and 1,024 seen ids per target", async () => {
		const s = make({ forwarding: false });
		s.hub.acquire("host");
		await until(() => s.count(SPOOL_SCRIPT) === 1);
		await s.t.settle();
		s.spool.push(
			Array.from(
				{ length: 1_100 },
				(_, i) => `${eventLine("Stop", uuid(i), 100 + i)}\n`,
			).join(""),
		);
		await s.t.run(2_000);
		expect(s.hub.hookState("host", uuid(0))).toBeUndefined();
		expect(s.hub.hookState("host", uuid(1_099))).toBeDefined();
		expect(s.hub.hookState("host", uuid(1_099 - 255))).toBeDefined();
		expect(s.hub.hookState("host", uuid(1_099 - 256))).toBeUndefined();
		expect(s.hub.seen("host").size).toBe(1_024);
		expect(s.hub.seen("host").has(uuid(0))).toBe(false);
		expect(s.hub.seen("host").has(uuid(1_099))).toBe(true);
	});

	it("keeps state and seen sessions after the last release", async () => {
		const s = make({ forwarding: false });
		const release = s.hub.acquire("host");
		await until(() => s.count(SPOOL_SCRIPT) === 1);
		await s.t.settle();
		s.spool.push(`${eventLine("PermissionRequest", A, 100)}\n`);
		await s.t.run(2_000);
		release();
		expect(s.hub.hookState("host", A)?.status).toBe("waiting");
		expect(s.hub.seen("host").has(A)).toBe(true);
		expect(s.hub.transport("host")).toBe("off");
	});

	it("never throws out of a failing script and tries again", async () => {
		const s = make({ forwarding: false });
		s.driver.runScript.mockRejectedValueOnce(new Error("ssh: no route"));
		s.hub.acquire("host");
		await until(() => s.driver.runScript.mock.calls.length === 1);
		await s.t.settle();
		await s.t.run(2_000);
		expect(s.count(SPOOL_SCRIPT)).toBeGreaterThanOrEqual(1);
		s.spool.push(`${eventLine("Stop", A, 5)}\n`);
		await s.t.run(2_000);
		expect(s.hub.hookState("host", A)?.status).toBe("idle");
	});

	it("stop closes every link and removes its socket folder", async () => {
		const s = make();
		s.hub.acquire("host");
		s.hub.acquire("dev-box");
		await until(() => s.tunnels.length === 2);
		const folder = s.tunnels[0]?.options.localSocket.replace(
			/\/[^/]+$/,
			"",
		) as string;
		expect(existsSync(folder)).toBe(true);
		await s.hub.stop();
		expect(s.tunnels.every((t) => t.close.mock.calls.length > 0)).toBe(true);
		expect(existsSync(folder)).toBe(false);
		expect(s.t.pending).toBe(0);
		expect(s.hub.transport("host")).toBe("off");
	});
});

describe("EventHub extra forwards (the bridge)", () => {
	const BRIDGE = "/tmp/cv-home/.local/state/neo/claude/bridge.sock";
	const forwards = async (target: string): Promise<ExtraForward[]> => [
		{ name: "bridge", localSocket: `/tmp/cv-b-x/b-${target}.sock` },
	];

	it("the link also forwards the bridge socket and reopens it after it exits, the transport stays the events forward's", async () => {
		const s = make({ forwards });
		const release = s.hub.acquire("host");
		await until(() => s.tunnels.length === 2);
		expect(s.tunnels[0]?.options).toMatchObject({
			target: "host",
			remoteSocket: REMOTE,
		});
		expect(s.tunnels[1]?.options).toEqual({
			target: "host",
			remoteSocket: BRIDGE,
			localSocket: "/tmp/cv-b-x/b-host.sock",
		});
		await s.t.run(500);
		await until(() => s.hub.transport("host") === "socket");
		// the bridge forward exits: only it is reopened, after the first reconnect wait, behind a prep that spares events.sock
		s.tunnels[1]?.exit();
		expect(s.hub.transport("host")).toBe("socket");
		expect(s.tunnels).toHaveLength(2);
		await s.t.run(999);
		expect(s.tunnels).toHaveLength(2);
		await s.t.run(1);
		await until(() => s.tunnels.length === 3);
		expect(s.count(PREP_BRIDGE_SCRIPT)).toBe(1);
		expect(s.count(PREP_SCRIPT)).toBe(1); // the full prep (it removes events.sock) ran once, at the start
		expect(s.tunnels[2]?.options.remoteSocket).toBe(BRIDGE);
		expect(s.hub.transport("host")).toBe("socket");
		expect(s.tunnels[0]?.close).not.toHaveBeenCalled();
		// the last release closes both
		release();
		expect(s.tunnels[0]?.close).toHaveBeenCalled();
		expect(s.tunnels[2]?.close).toHaveBeenCalled();
		expect(s.t.pending).toBe(0);
	});

	it("the approve forward is reopened behind its own prep, which spares the other sockets", async () => {
		const APPROVE = "/tmp/cv-home/.local/state/neo/claude/approve.sock";
		const s = make({
			forwards: async () => [
				{ name: "bridge", localSocket: "/tmp/cv-b-x/b-host.sock" },
				{ name: "approve", localSocket: "/tmp/cv-a-x/a-0123456789ab.sock" },
			],
		});
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 3);
		expect(s.tunnels[2]?.options).toEqual({
			target: "host",
			remoteSocket: APPROVE,
			localSocket: "/tmp/cv-a-x/a-0123456789ab.sock",
		});
		await s.t.run(500);
		await until(() => s.hub.transport("host") === "socket");
		s.tunnels[2]?.exit();
		await s.t.run(1_000);
		await until(() => s.tunnels.length === 4);
		expect(s.count(PREP_APPROVE_SCRIPT)).toBe(1);
		expect(s.count(PREP_BRIDGE_SCRIPT)).toBe(0);
		expect(s.tunnels[3]?.options.remoteSocket).toBe(APPROVE);
		expect(s.tunnels[0]?.close).not.toHaveBeenCalled();
		expect(s.tunnels[1]?.close).not.toHaveBeenCalled();
		expect(s.hub.transport("host")).toBe("socket");
	});

	it("a bridge forward that cannot open does not change the transport and is tried again with a growing wait", async () => {
		const s = make({ forwards });
		let fail = true;
		const open = s.driver.openReverseTunnel as ReturnType<typeof vi.fn>;
		const real = open.getMockImplementation();
		open.mockImplementation(async (opts: { remoteSocket: string }) => {
			if (fail && opts.remoteSocket === BRIDGE) throw new Error("ssh failed");
			return (real as (o: unknown) => Promise<Tunnel>)(opts);
		});
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		await s.t.run(500);
		await until(() => s.hub.transport("host") === "socket");
		await s.t.run(1_000);
		await s.t.run(2_000);
		expect(s.count(PREP_BRIDGE_SCRIPT)).toBe(2);
		expect(s.hub.transport("host")).toBe("socket");
		fail = false;
		await s.t.run(5_000);
		await until(() => s.tunnels.length === 2);
		expect(s.tunnels[1]?.options.remoteSocket).toBe(BRIDGE);
	});

	it("when the events forward is reopened the bridge forward goes with it", async () => {
		const s = make({ forwards });
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 2);
		s.tunnels[0]?.exit();
		expect(s.tunnels[1]?.close).toHaveBeenCalled();
		await s.t.run(1_000);
		await until(() => s.tunnels.length === 4);
		expect(s.tunnels[2]?.options.remoteSocket).toBe(REMOTE);
		expect(s.tunnels[3]?.options.remoteSocket).toBe(BRIDGE);
	});

	it("forwards that throw or a driver without forwarding leave the events link as it is", async () => {
		const s = make({
			forwards: async () => {
				throw new Error("no listener");
			},
		});
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		await s.t.run(500);
		await until(() => s.hub.transport("host") === "socket");
		const plain = make({ forwards, forwarding: false });
		plain.hub.acquire("host");
		await plain.t.settle();
		expect(plain.tunnels).toHaveLength(0);
	});
});

describe("EventHub re-checks", () => {
	it("pings again every 30 s and drops to the spool and reopens when two pings in a row do not come", async () => {
		const s = make();
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		await s.t.run(500);
		await until(() => s.hub.transport("host") === "socket");
		expect(s.count(CHECK_SCRIPT)).toBe(1);
		await s.t.run(30_000);
		expect(s.count(CHECK_SCRIPT)).toBe(2);
		expect(s.hub.transport("host")).toBe("socket");
		// the forward is up but nobody answers any more (a half-open connection, neo's listener gone)
		s.setPing(false);
		await s.t.run(30_000);
		expect(s.count(CHECK_SCRIPT)).toBe(3);
		// one miss is only a miss
		expect(s.hub.transport("host")).toBe("socket");
		await s.t.run(1_500);
		expect(s.count(CHECK_SCRIPT)).toBe(4);
		expect(s.hub.transport("host")).toBe("spool");
		expect(s.tunnels[0]?.close).toHaveBeenCalled();
		await s.t.run(1_000);
		await until(() => s.tunnels.length === 2);
	});

	it("one failed check does not tear a healthy link down", async () => {
		const s = make();
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		await s.t.run(500);
		await until(() => s.hub.transport("host") === "socket");
		s.setPing(false);
		await s.t.run(30_000);
		s.setPing(true);
		await s.t.run(1_500);
		expect(s.hub.transport("host")).toBe("socket");
		expect(s.tunnels).toHaveLength(1);
		expect(s.tunnels[0]?.close).not.toHaveBeenCalled();
		// and the miss was forgotten: one more miss later is again only one
		s.setPing(false);
		await s.t.run(30_000);
		s.setPing(true);
		await s.t.run(1_500);
		expect(s.hub.transport("host")).toBe("socket");
		expect(s.tunnels).toHaveLength(1);
	});

	it("a machine without perl is checked once, then rarely, and its forward stays up", async () => {
		const s = make({ pingWorks: false });
		s.setCheckCode(4);
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		await s.t.run(500);
		expect(s.count(CHECK_SCRIPT)).toBe(1);
		await s.t.run(600_000);
		expect(s.count(CHECK_SCRIPT)).toBe(1);
		expect(s.hub.transport("host")).toBe("spool");
		expect(s.tunnels).toHaveLength(1);
		// it is looked at again after a long while (perl may have been installed since)
		await s.t.run(1_300_000);
		expect(s.count(CHECK_SCRIPT)).toBe(2);
	});

	it("keeps pinging while the link says spool, and says socket when the forward comes up late", async () => {
		const s = make({ pingWorks: false });
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		await s.t.run(500 + 1_500 + 3_000);
		expect(s.count(CHECK_SCRIPT)).toBe(3);
		expect(s.hub.transport("host")).toBe("spool");
		s.setPing(true);
		await s.t.run(30_000);
		await until(() => s.hub.transport("host") === "socket");
		// the failed pings of a spool link did not tear the forward down
		expect(s.tunnels).toHaveLength(1);
	});

	it("a check that was in flight when the forward died does not start a second chain", async () => {
		const s = make();
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		const release = s.holdChecks();
		await s.t.run(500);
		expect(s.count(CHECK_SCRIPT)).toBe(1);
		// the forward dies while the check ssh is still out
		s.tunnels[0]?.exit();
		await s.t.settle();
		release();
		await s.t.settle();
		await s.t.run(1_000);
		await until(() => s.tunnels.length === 2);
		await s.t.run(10_000);
		await until(() => s.hub.transport("host") === "socket");
		const before = s.count(CHECK_SCRIPT);
		await s.t.run(120_000);
		// one chain: a check every 30 s (not two)
		expect(s.count(CHECK_SCRIPT) - before).toBe(4);
	});
});

describe("EventHub event rate", () => {
	it("takes at most 50 events a second from the socket and the rest are dropped", async () => {
		let clock = 1_000;
		const s = make({ limits: { eventsPerSecond: 5 }, now: () => clock });
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		const got: SpoolEvent[] = [];
		s.hub.subscribe("host", (e) => got.push(e));
		const local = s.tunnels[0]?.options.localSocket as string;
		for (let i = 0; i < 30; i++)
			await writeLine(local, eventLine("Stop", uuid(i), 100 + i));
		await s.t.settle();
		expect(got).toHaveLength(5);
		clock += 1_000;
		for (let i = 30; i < 60; i++)
			await writeLine(local, eventLine("Stop", uuid(i), 100 + i));
		await s.t.settle();
		expect(got).toHaveLength(10);
	});

	it("answers no to the events above the rate, so the hook spools them and they are not lost", async () => {
		const clock = 1_000;
		const s = make({ limits: { eventsPerSecond: 2 }, now: () => clock });
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		const local = s.tunnels[0]?.options.localSocket as string;
		const answers: string[] = [];
		for (let i = 0; i < 4; i++)
			answers.push(await askLine(local, eventLine("Stop", uuid(i), 100 + i)));
		expect(answers).toEqual(["ok\n", "ok\n", "no\n", "no\n"]);
	});

	it("drains the spool within 2 s after a nack on a socket link, not on the next 30 s tick", async () => {
		const clock = 1_000;
		const s = make({ limits: { eventsPerSecond: 2 }, now: () => clock });
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		await s.t.run(500);
		await until(() => s.hub.transport("host") === "socket");
		const got: SpoolEvent[] = [];
		s.hub.subscribe("host", (e) => got.push(e));
		const local = s.tunnels[0]?.options.localSocket as string;
		// no nack, no early drain: the socket link drains every 30 s
		const idle = s.count(SPOOL_SCRIPT);
		await s.t.run(2_000);
		expect(s.count(SPOOL_SCRIPT)).toBe(idle);
		expect(await askLine(local, eventLine("Stop", uuid(0), 100))).toBe("ok\n");
		expect(await askLine(local, eventLine("Stop", uuid(1), 101))).toBe("ok\n");
		// the third is above the rate: nacked, the hook writes it to the spool
		expect(await askLine(local, eventLine("Stop", uuid(2), 102))).toBe("no\n");
		expect(await askLine(local, eventLine("Stop", uuid(3), 103))).toBe("no\n");
		s.spool.push(
			`${eventLine("Stop", uuid(2), 102)}\n${eventLine("Stop", uuid(3), 103)}\n`,
		);
		const before = s.count(SPOOL_SCRIPT);
		await s.t.run(2_000);
		// one drain for the two nacks, within 2 s, and it delivered both
		expect(s.count(SPOOL_SCRIPT) - before).toBe(1);
		expect(got.map((e) => e.session)).toEqual([
			uuid(0),
			uuid(1),
			uuid(2),
			uuid(3),
		]);
		// and the regular 30 s tick still runs after it
		await s.t.run(30_000);
		expect(s.count(SPOOL_SCRIPT) - before).toBeGreaterThanOrEqual(2);
	});

	it("does not limit the spool: a backlog is read whole", async () => {
		const s = make({ forwarding: false, limits: { eventsPerSecond: 5 } });
		s.hub.acquire("host");
		await until(() => s.count(SPOOL_SCRIPT) === 1);
		await s.t.settle();
		s.spool.push(
			Array.from(
				{ length: 40 },
				(_, i) => `${eventLine("Stop", uuid(i), 100 + i)}\n`,
			).join(""),
		);
		await s.t.run(2_000);
		expect(s.hub.seen("host").size).toBe(40);
	});
});

describe("EventHub trusts events only of an installed plugin", () => {
	it("drops events of a machine whose plugin is not installed, and the state they would have made", async () => {
		const s = make({ verify: async () => false });
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		const got: SpoolEvent[] = [];
		s.hub.subscribe("host", (e) => got.push(e));
		await writeLine(
			s.tunnels[0]?.options.localSocket as string,
			eventLine("PermissionRequest", A, 100),
		);
		s.spool.push(`${eventLine("PermissionRequest", B, 100)}\n`);
		await s.t.run(2_000);
		expect(got).toEqual([]);
		expect(s.hub.hookState("host", A)).toBeUndefined();
		expect(s.hub.hookState("host", B)).toBeUndefined();
		expect(s.hub.seen("host").size).toBe(0);
	});

	it("still answers ok to them: a line from a plugin neo does not vouch for is not worth a spool entry", async () => {
		const s = make({ verify: async () => false });
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		await s.t.settle();
		const local = s.tunnels[0]?.options.localSocket as string;
		expect(await askLine(local, eventLine("Stop", A, 100))).toBe("ok\n");
	});

	it("holds events that arrive before the first check and applies them in order when it says installed", async () => {
		let answer: (ok: boolean) => void = () => {};
		const s = make({
			verify: () =>
				new Promise<boolean>((resolve) => {
					answer = resolve;
				}),
		});
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		const got: string[] = [];
		s.hub.subscribe("host", (e) => got.push(e.event));
		const local = s.tunnels[0]?.options.localSocket as string;
		await writeLine(local, eventLine("UserPromptSubmit", A, 100));
		await writeLine(local, eventLine("PermissionRequest", A, 101));
		await s.t.settle();
		expect(got).toEqual([]);
		expect(s.hub.hookState("host", A)).toBeUndefined();
		answer(true);
		await until(() => got.length === 2);
		expect(got).toEqual(["UserPromptSubmit", "PermissionRequest"]);
		expect(s.hub.hookState("host", A)?.status).toBe("waiting");
	});

	it("checks again every minute, and forgets what a plugin that turned modified told", async () => {
		let installed = true;
		const s = make({ verify: async () => installed });
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		const local = s.tunnels[0]?.options.localSocket as string;
		await writeLine(local, eventLine("PermissionRequest", A, 100));
		await until(() => s.hub.hookState("host", A) !== undefined);
		installed = false;
		await s.t.run(60_000);
		expect(s.hub.hookState("host", A)).toBeUndefined();
		await writeLine(local, eventLine("Stop", A, 200));
		await s.t.settle();
		expect(s.hub.hookState("host", A)).toBeUndefined();
		installed = true;
		await s.t.run(60_000);
		await writeLine(local, eventLine("Stop", A, 300));
		await until(() => s.hub.hookState("host", A)?.status === "idle");
	});

	it("invalidate checks at once (after an install or a remove)", async () => {
		let installed = false;
		const s = make({ verify: async () => installed });
		s.hub.acquire("host");
		await until(() => s.tunnels.length === 1);
		const local = s.tunnels[0]?.options.localSocket as string;
		await writeLine(local, eventLine("Stop", A, 100));
		await s.t.settle();
		expect(s.hub.hookState("host", A)).toBeUndefined();
		installed = true;
		s.hub.invalidate("host");
		await s.t.settle();
		await writeLine(local, eventLine("Stop", A, 200));
		await until(() => s.hub.hookState("host", A) !== undefined);
	});
});
