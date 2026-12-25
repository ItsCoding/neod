import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import type {
	RemoteExit,
	RunScriptOptions,
	ServerScriptOptions,
} from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { servers, WHO } from "../ssh-servers/test-support.js";
import { ARM_SCRIPT } from "./approval/arm-script.js";
import { ApprovalService } from "./approval/service.js";
import { BUNDLE } from "./plugin/bundle.gen.js";
import { PROBE_SCRIPT } from "./probe.js";
import { ClaudeServers } from "./servers.js";

// The approvals of saved servers: what one server's listener brings becomes a card of that server's sessions only, the
// verdict goes back on the connection that asked and on no other, and nothing is asked of a server neod is not listening to.

const T1 = "abcdefghij";
const T2 = "klmnopqrst";
const SID = "11111111-1111-4111-8111-111111111111";

interface Listener {
	target: string;
	say(line: string): void;
	/** What neod wrote to it, without its heartbeats. */
	said(): string;
	cut(): void;
	killed: boolean;
}

class Fake {
	listeners: Listener[] = [];
	/** Every script that went over `runScript`. */
	runs: RunScriptOptions[] = [];
	/** Every script of any kind, over either way. */
	scripts = 0;
	installed = new Set<string>();

	runScript = async (options: RunScriptOptions) => {
		this.scripts += 1;
		this.runs.push(options);
		const stdout =
			options.script === PROBE_SCRIPT
				? [
						"pane 100",
						`reg ${JSON.stringify({ pid: 102, sessionId: SID, cwd: "/home/user/proj", startedAt: 1, status: "busy" })}`,
						"ps 100 1",
						"ps 102 100",
						"end",
						"",
					].join("\n")
				: "";
		return { code: 0, stdout, stderr: "" };
	};

	#status(target: string): string {
		const files = BUNDLE.files
			.filter((f) => f.path.startsWith("neo/"))
			.map(
				(f) =>
					`file ${createHash("sha256").update(f.content, "utf8").digest("hex")} ${f.path.slice(4)}`,
			);
		return [
			"tmux yes",
			"cli yes",
			"jq yes",
			"perl yes",
			"homecheck ok",
			...(this.installed.has(target)
				? [
						`entry "neo@neo-os": [{"version":"${BUNDLE.version}","installPath":"/home/user/p"}]`,
						...files,
					]
				: []),
			"end",
		].join("\n");
	}

	spawnServerScript = async ({ target, script }: ServerScriptOptions) => {
		this.scripts += 1;
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		let done: (exit: RemoteExit) => void = () => {};
		const exited = new Promise<RemoteExit>((resolve) => {
			done = resolve;
		});
		let said = "";
		stdin.on("data", (chunk) => {
			said += chunk.toString("utf8");
		});
		const listener: Listener = {
			target,
			say: (line) => stdout.write(`${line}\n`),
			said: () => said.replace(/^\.\n/gm, ""),
			cut: () => {
				listener.killed = true;
				stdout.end();
				done({ code: 255, stderr: "" });
			},
			killed: false,
		};
		if (script.startsWith("# neo-server:listen")) {
			this.listeners.push(listener);
			stdout.write("ready\n");
		} else
			stdin.on("end", () => {
				let out = "";
				if (script.includes("plugin install neo@neo-os")) {
					this.installed.add(target);
					out = "neo-cv:ok\n";
				} else if (script.includes("plugin uninstall neo@neo-os"))
					out = "neo-cv:ok\n";
				else if (script.startsWith("# neo-server:check"))
					out = this.#status(target);
				stdout.end(out);
				done({ code: 0, stderr: "" });
			});
		return {
			stdin,
			stdout,
			exited,
			kill: () => {
				listener.killed = true;
				stdout.end();
				done({ code: null, stderr: "" });
			},
		};
	};

	/** The listener of a server that neod is on now. */
	of(target: string): Listener {
		const found = this.listeners.findLast((l) => l.target === target);
		if (!found) throw new Error(`no listener for ${target}`);
		return found;
	}
}

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0)) await fn();
});

const pause = (ms = 60) => new Promise((done) => setTimeout(done, ms));

async function setup(limits: { reconnectMs?: number[] } = {}) {
	const world = servers();
	const fake = new Fake();
	const sessions: Array<{
		id: string;
		target: string;
		state: string;
		answering?: { state: string };
	}> = [];
	const pushes: Array<{ title: string; body: string; href?: string }> = [];
	const rows: Array<{
		action: string;
		target: string;
		detail: Record<string, unknown>;
	}> = [];
	let claude: ClaudeServers;
	const approvals = new ApprovalService({
		run: (options) => claude.run(options),
		driverTarget: (target) => target,
		link: {
			acquire: (target) => claude.hub.acquire(target),
			transport: (target) => claude.hub.transport(target),
			pluginTrusted: (target) => claude.hub.pluginTrusted(target),
		},
		hookEvents: (target, cb) => claude.hub.subscribe(target, cb),
		sessionName: (id) => (id === T1 ? "one" : "two"),
		terminalEnded: (id) => !sessions.some((s) => s.id === id),
		notify: {
			send: async (event) => {
				pushes.push(event);
				return { idle: false, delivered: 1, failed: 0, held: 0 };
			},
		},
		audit: (row) => rows.push(row),
		auditKey: () => Buffer.alloc(32, 7),
		clock: () => world.clock.now,
	});
	claude = new ClaudeServers({
		db: world.db,
		clock: () => world.clock.now,
		store: world.store,
		connections: world.connections,
		driver: () => fake,
		sessions: () => sessions,
		approvals,
		limits: {
			reconnectMs: limits.reconnectMs ?? [15],
			checkMs: [60_000],
			recheckMs: 60_000,
			nackDrainMs: 5,
		},
	});
	cleanup.push(async () => {
		await approvals.stop();
		await claude.stop();
		world.close();
	});
	const a = (await world.service.add(world.addInput(), WHO)).id;
	const b = (
		await world.service.add(
			world.addInput({ name: "db-02", address: "192.168.1.51" }),
			WHO,
		)
	).id;
	await claude.enable(a, WHO);
	await claude.enable(b, WHO);
	sessions.push(
		{ id: T1, target: a, state: "running" },
		{ id: T2, target: b, state: "running" },
	);
	claude.reconcile();
	await vi.waitFor(() => {
		expect(claude.status(a)).toBe("on");
		expect(claude.status(b)).toBe("on");
	});
	const arm = async (target: string, terminal: string) => {
		await approvals.commitArm(
			await approvals.prepareArm(target, terminal),
			"all",
		);
	};
	return {
		...world,
		fake,
		sessions,
		approvals,
		claude,
		a,
		b,
		arm,
		pushes,
		rows,
		cards: (terminal = T1) => approvals.message(terminal).requests,
	};
}

let counter = 0;
const requestId = () => `1766000000-${++counter}-0123456789ab`;
const request = (id: string, over: Record<string, unknown> = {}) =>
	JSON.stringify({
		v: 1,
		id,
		event: "PermissionRequest",
		session: SID,
		cwd: "/home/user/proj",
		tool: "Bash",
		toolUse: `toolu_${id.split("-")[1]}`,
		input: { command: "npm test" },
		mode: "default",
		wait: 900,
		...over,
	});

/** A request from a server's listener, and its card once neod has it. */
async function asked(
	t: Awaited<ReturnType<typeof setup>>,
	target: string,
	n: number,
	terminal = T1,
) {
	const id = requestId();
	t.fake.of(target).say(`q ${n} ${request(id)}`);
	await vi.waitFor(() =>
		expect(t.cards(terminal).find((c) => c.id === id)?.state).toBe("pending"),
	);
	return id;
}

describe("answering the dialogs of Claude on a saved server", () => {
	it("switches a session on with scripts that carry the saved-server opt-in", async () => {
		const t = await setup();
		await t.arm(t.a, T1);
		expect(t.approvals.message(T1).arm).toMatchObject({
			claudeSession: SID,
			scope: "all",
		});
		expect(t.fake.runs.length).toBeGreaterThan(0);
		for (const run of t.fake.runs)
			expect(run).toMatchObject({ target: t.a, savedServer: true });
		expect(t.fake.runs.at(-1)).toMatchObject({
			script: ARM_SCRIPT,
			args: ["sync", SID],
		});
	});

	it("shows a card for a request of the armed server, pushes, and writes the verdict to that connection only", async () => {
		const t = await setup();
		await t.arm(t.a, T1);
		const id = await asked(t, t.a, 1);
		expect(t.pushes).toMatchObject([
			{ title: "Session one needs approval (Bash)", body: "npm test" },
		]);
		expect(t.approvals.hasPending(t.a, SID)).toBe(true);
		expect(t.fake.of(t.a).said()).toBe("");
		t.approvals.answer(T1, { request: id, verdict: "allow" });
		expect(t.fake.of(t.a).said()).toBe(
			`v 1 {"v":1,"id":"${id}","verdict":"allow"}\nc 1\n`,
		);
		expect(t.fake.of(t.b).said()).toBe("");
		expect(() =>
			t.approvals.answer(T1, { request: id, verdict: "allow" }),
		).toThrow("Already answered.");
		expect(t.rows.map((r) => r.action)).toEqual([
			"claude.approve.request",
			"claude.approve",
		]);
		expect(t.rows[1]?.detail).toMatchObject({
			machine: t.a,
			outcome: "delivered",
		});
	});

	it("gives a server no say about another's sessions", async () => {
		const t = await setup();
		await t.arm(t.a, T1);
		// the other server names the very Claude session that is armed on the first
		t.fake.of(t.b).say(`q 1 ${request(requestId())}`);
		await vi.waitFor(() => expect(t.fake.of(t.b).said()).toBe("c 1\n"));
		expect(t.cards(T1)).toEqual([]);
		expect(t.cards(T2)).toEqual([]);
		expect(t.pushes).toEqual([]);
		// armed there as well, its card is its own session's, and the verdict goes to it alone
		await t.arm(t.b, T2);
		const id = await asked(t, t.b, 2, T2);
		expect(t.cards(T1)).toEqual([]);
		expect(() =>
			t.approvals.answer(T1, { request: id, verdict: "allow" }),
		).toThrow("This request is not open.");
		t.approvals.answer(T2, { request: id, verdict: "deny" });
		expect(t.fake.of(t.b).said()).toContain(`v 2 {"v":1,"id":"${id}"`);
		expect(t.fake.of(t.a).said()).toBe("");
	});

	it("takes nothing of a server for a session that was not switched on", async () => {
		const t = await setup();
		t.fake.of(t.a).say(`q 1 ${request(requestId())}`);
		t.fake.of(t.a).say("q 2 not a request");
		await vi.waitFor(() => expect(t.fake.of(t.a).said()).toBe("c 1\nc 2\n"));
		expect(t.cards()).toEqual([]);
		expect(t.approvals.message(T1).arm).toBeNull();
	});

	it("closes the card when the connection is lost, and the next connection gets no verdict of it", async () => {
		const t = await setup();
		await t.arm(t.a, T1);
		const id = await asked(t, t.a, 1);
		const old = t.fake.of(t.a);
		old.cut();
		await vi.waitFor(() => expect(t.cards()[0]?.state).toBe("expired"));
		await vi.waitFor(() => expect(t.fake.of(t.a)).not.toBe(old));
		expect(() =>
			t.approvals.answer(T1, { request: id, verdict: "allow" }),
		).toThrow("This dialog has closed.");
		// the session stays switched on; the new listener numbers from 1 again, and only its own request is answered
		expect(t.approvals.message(T1).arm).not.toBeNull();
		await vi.waitFor(() => expect(t.claude.status(t.a)).toBe("on"));
		const next = await asked(t, t.a, 1);
		t.approvals.answer(T1, { request: next, verdict: "allow" });
		expect(t.fake.of(t.a).said()).toContain(`"id":"${next}"`);
		expect(t.fake.of(t.a).said()).not.toContain(`"id":"${id}"`);
		expect(old.said()).toBe("");
	});

	it("closes the card of a hook that gave up on the server", async () => {
		const t = await setup();
		await t.arm(t.a, T1);
		const id = await asked(t, t.a, 1);
		t.fake.of(t.a).say("x 1");
		await vi.waitFor(() => expect(t.cards()[0]?.state).toBe("expired"));
		expect(() =>
			t.approvals.answer(T1, { request: id, verdict: "allow" }),
		).toThrow("This dialog has closed.");
		expect(t.fake.of(t.a).said()).toBe("");
	});

	it("says that a dialog was answered in the terminal, from the server's own events only", async () => {
		const t = await setup();
		await t.arm(t.a, T1);
		const id = await asked(t, t.a, 1);
		const event = JSON.stringify({
			v: 1,
			at: 1_800_000_000,
			event: "PostToolUse",
			session: SID,
			toolUse: `toolu_${id.split("-")[1]}`,
		});
		// the same event from another server touches nothing
		t.fake.of(t.b).say(`e 1 ${event}`);
		await vi.waitFor(() => expect(t.fake.of(t.b).said()).toContain("a 1 ok"));
		await pause();
		expect(t.cards()[0]?.state).toBe("pending");
		t.fake.of(t.a).say(`e 2 ${event}`);
		await vi.waitFor(() =>
			expect(t.cards()[0]).toMatchObject({
				state: "superseded",
				endReason: "answered-elsewhere",
			}),
		);
		expect(() =>
			t.approvals.answer(T1, { request: id, verdict: "allow" }),
		).toThrow("answered in the terminal");
		expect(t.fake.of(t.a).said()).not.toContain("v 1");
	});

	it.each(["switched off", "removed", "reached another way"])(
		"ends every arm and card of a server that is %s",
		async (how) => {
			const t = await setup();
			await t.arm(t.a, T1);
			await t.arm(t.b, T2);
			const id = await asked(t, t.a, 1);
			const old = t.fake.of(t.a);
			if (how === "switched off") await t.claude.disable(t.a, WHO);
			else if (how === "removed") {
				// what the servers' service does before a server's row goes
				t.claude.drop(t.a);
			} else {
				t.store.update(t.a, { address: "192.168.1.99" });
				t.claude.reconcile();
			}
			expect(t.approvals.message(T1).arm).toBeNull();
			expect(t.cards()[0]?.state).not.toBe("pending");
			expect(() =>
				t.approvals.answer(T1, { request: id, verdict: "allow" }),
			).toThrow();
			expect(old.said()).not.toContain("v 1");
			// the other server's arm stays
			expect(t.approvals.message(T2).arm).not.toBeNull();
		},
	);

	it("takes no request over a listener of a server that was just switched off", async () => {
		const t = await setup();
		await t.arm(t.a, T1);
		const old = t.fake.of(t.a);
		await t.claude.disable(t.a, WHO);
		old.say(`q 1 ${request(requestId())}`);
		await pause();
		expect(t.cards()).toEqual([]);
		expect(old.said()).not.toContain("v 1");
	});

	it("asks nothing of a server it is not listening to", async () => {
		const t = await setup({ reconnectMs: [60_000] });
		t.fake.of(t.a).cut();
		await vi.waitFor(() => expect(t.claude.status(t.a)).toBe("away"));
		const before = t.fake.scripts;
		await expect(t.approvals.prepareArm(t.a, T1)).rejects.toThrow(
			"neod is not connected to web-02 right now.",
		);
		await expect(
			t.claude.run({ target: t.a, script: "true" }),
		).rejects.toBeInstanceOf(NeoError);
		expect(t.fake.scripts).toBe(before);
	});

	it.each([
		[
			"a refused password",
			{ signIn: "password" as const, passwordRefusedAt: 1 },
		],
		["a changed host key", { hostKey: null }],
	])(
		"asks nothing of a server with %s, though it still listens",
		async (_what, patch) => {
			const t = await setup();
			t.store.update(t.a, patch);
			const before = t.fake.scripts;
			await expect(t.approvals.prepareArm(t.a, T1)).rejects.toThrow(
				/not connected/,
			);
			expect(t.fake.scripts).toBe(before);
		},
	);
});
