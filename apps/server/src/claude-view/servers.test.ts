import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import type {
	ClaudeReadOptions,
	RemoteExit,
	RunScriptOptions,
	ServerScriptOptions,
} from "@neo/host";
import { HOST_KEY_CHANGED_WORDS, NeoError } from "@neo/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { audit, type sshServer } from "../db/schema.js";
import { servers, WHO } from "../ssh-servers/test-support.js";
import { CHECK_SCRIPT } from "./events-socket.js";
import { ClaudeNotifier } from "./notifier.js";
import { NotifyLoop } from "./notify-loop.js";
import { BUNDLE } from "./plugin/bundle.gen.js";
import { ClaudeServers } from "./servers.js";

const TERMINAL = "abcdefghij";
const SID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

type Kind =
	"listen" | "check" | "install" | "remove" | "roster" | "ping" | "spool";

interface Listener {
	target: string;
	say(line: string): void;
	/** The connection is gone. */
	cut(): void;
	said(): string;
	killed: boolean;
}

/** The saved servers as neod's scripts meet them. */
class Scripts {
	calls: Array<{ target: string; kind: Kind; script: string }> = [];
	listeners: Listener[] = [];
	tools = { tmux: true, cli: true, jq: true, perl: true };
	installed = new Set<string>();
	/** The next call of this kind answers once this is let go. */
	held: { kind: Kind; until: Promise<void> } | undefined;
	/** What the install script says last. */
	installSays = "neo-cv:ok";
	/** How the ssh of the next calls fails. */
	failure: string | undefined;
	/** What Claude says of itself in the registry file. */
	status = "busy";

	count = (kind: Kind) => this.calls.filter((c) => c.kind === kind).length;
	live = () => this.listeners.filter((l) => !l.killed);

	/** What was asked of the shared connection, in order. */
	shared: string[] = [];
	holdServer = (target: string) => {
		this.shared.push(`hold ${target}`);
		return {
			connect: async () => {
				this.shared.push(`connect ${target}`);
			},
			release: () => {
				this.shared.push(`release ${target}`);
			},
		};
	};
	resetServer = (target: string) => {
		this.shared.push(`reset ${target}`);
	};
	runScript = vi.fn(async (_o: RunScriptOptions) => ({
		code: 0,
		stdout: "",
		stderr: "",
	}));
	readClaudeTranscript = vi.fn(async (_o: ClaudeReadOptions) => null);

	#answer(target: string, kind: Kind): string {
		if (kind === "install") {
			this.installed.add(target);
			return `${this.installSays}\n`;
		}
		if (kind === "remove") {
			this.installed.delete(target);
			return "neo-cv:ok\n";
		}
		if (kind === "check") {
			const { tmux, cli, jq, perl } = this.tools;
			const files = BUNDLE.files
				.filter((f) => f.path.startsWith("neo/"))
				.map(
					(f) =>
						`file ${createHash("sha256").update(f.content, "utf8").digest("hex")} ${f.path.slice(4)}`,
				);
			const word = (yes: boolean) => (yes ? "yes" : "no");
			return [
				`tmux ${word(tmux)}`,
				`cli ${word(cli)}`,
				`jq ${word(jq)}`,
				`perl ${word(perl)}`,
				"homecheck ok",
				...(this.installed.has(target)
					? [
							`entry "neo@neo-os": [{"version":"${BUNDLE.version}","installPath":"/home/user/.claude/plugins/cache/neo-os/neo/1"}]`,
							...files,
						]
					: []),
				"end",
			].join("\n");
		}
		if (kind === "roster")
			return [
				`tpane neo-${TERMINAL} 100 %0 77`,
				`reg ${JSON.stringify({ pid: 101, sessionId: SID, cwd: "/home/user", startedAt: 1, status: this.status })}`,
				"ps 100 1",
				"ps 101 100",
				"end",
			].join("\n");
		return "";
	}

	spawnServerScript = async ({ target, script }: ServerScriptOptions) => {
		const kind: Kind = script.startsWith("# neo-server:listen")
			? "listen"
			: script.startsWith("# neo-server:check")
				? "check"
				: script.includes("plugin install neo@neo-os")
					? "install"
					: script.includes("plugin uninstall neo@neo-os")
						? "remove"
						: script === CHECK_SCRIPT
							? "ping"
							: script.includes("list-panes")
								? "roster"
								: "spool";
		this.calls.push({ target, kind, script });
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
			cut: () => {
				listener.killed = true;
				stdout.end();
				done({ code: 255, stderr: "" });
			},
			said: () => said,
			killed: false,
		};
		const failure = this.failure;
		let until = Promise.resolve();
		if (this.held?.kind === kind) {
			until = this.held.until;
			this.held = undefined;
		}
		if (failure !== undefined) {
			stdout.end();
			done({
				code: 255,
				stderr: "",
				failure: new NeoError("UNAVAILABLE", failure),
			});
		} else if (kind === "listen") {
			this.listeners.push(listener);
			void until.then(() => stdout.write("ready\n"));
		} else {
			stdin.on("end", () => {
				void until.then(() => {
					stdout.end(this.#answer(target, kind));
					done({ code: kind === "ping" ? 5 : 0, stderr: "" });
				});
			});
		}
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
}

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0)) await fn();
});

const FAST = {
	reconnectMs: [15],
	checkMs: [60_000],
	recheckMs: 60_000,
	nackDrainMs: 5,
};

async function setup(limits: Partial<typeof FAST> = {}) {
	const world = servers();
	const scripts = new Scripts();
	const sessions: Array<{
		id: string;
		target: string;
		state: string;
		kept?: boolean;
		answering?: { state: string };
	}> = [];
	const answered: string[] = [];
	const claude = new ClaudeServers({
		db: world.db,
		clock: () => world.clock.now,
		store: world.store,
		connections: world.connections,
		driver: () => scripts,
		sessions: () => sessions,
		limits: { ...FAST, ...limits },
		answered: (target) => answered.push(target),
	});
	cleanup.push(async () => {
		await claude.stop();
		world.close();
	});
	const { id } = await world.service.add(world.addInput(), WHO);
	const session = (over: Partial<(typeof sessions)[number]> = {}) => {
		sessions.push({ id: TERMINAL, target: id, state: "running", ...over });
	};
	const pluginRows = () =>
		world.db
			.select()
			.from(audit)
			.all()
			.filter((row) => row.action.startsWith("claude."));
	const set = (patch: Partial<typeof sshServer.$inferInsert>) =>
		world.store.update(id, patch);
	const listening = async () => {
		claude.reconcile();
		await vi.waitFor(() => expect(claude.status(id)).toBe("on"));
	};
	const pause = (ms = 80) => new Promise((done) => setTimeout(done, ms));
	return {
		...world,
		scripts,
		sessions,
		claude,
		answered,
		id,
		session,
		pluginRows,
		set,
		listening,
		pause,
	};
}

describe("the Claude Code switch of a saved server", () => {
	it("is off by default: nothing is asked of the server, whatever runs there", async () => {
		const t = await setup();
		t.session();
		t.claude.reconcile();
		await t.pause();
		expect(await t.claude.view(t.id)).toEqual({
			on: false,
			left: false,
			check: null,
			listening: false,
			note: null,
		});
		expect(await t.claude.state(t.id, TERMINAL)).toBe("none");
		expect(t.scripts.calls).toEqual([]);
		expect(t.claude.status(t.id)).toBe("off");
		expect(t.claude.status("host")).toBeUndefined();
	});

	it("looks what is there, installs the plugin and writes it to the audit", async () => {
		const t = await setup();
		const view = await t.claude.enable(t.id, WHO);
		expect(view).toMatchObject({
			on: true,
			left: false,
			listening: false,
			check: {
				claude: true,
				jq: true,
				perl: true,
				tmux: true,
				plugin: "installed",
			},
		});
		expect(view.note).toMatch(/while a session in tmux runs/);
		expect(t.scripts.count("install")).toBe(1);
		expect(t.pluginRows()).toMatchObject([
			{
				action: "claude.plugin.install",
				target: "web-02",
				detail: {
					server: t.id,
					version: BUNDLE.version,
					outcome: "installed",
				},
			},
		]);
	});

	it.each([
		["cli", "Claude Code (no claude command found)"],
		["perl", "perl"],
		["tmux", "tmux"],
	] as const)(
		"says plainly that %s is missing and stays off",
		async (tool, word) => {
			const t = await setup();
			t.scripts.tools[tool] = false;
			await expect(t.claude.enable(t.id, WHO)).rejects.toThrow(
				`Missing on web-02 for the user “user”: ${word}.`,
			);
			expect(t.scripts.count("install")).toBe(0);
			expect((await t.claude.view(t.id)).on).toBe(false);
		},
	);

	it("is refused for a server whose sessions neod keeps, without asking it", async () => {
		const t = await setup();
		t.set({ keep: "neod" });
		await expect(t.claude.enable(t.id, WHO)).rejects.toThrow(
			/only in sessions kept in tmux/,
		);
		expect(t.scripts.calls).toEqual([]);
	});

	it("listens only while a session in tmux runs on the server", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.claude.reconcile();
		t.session({ kept: true });
		t.claude.reconcile();
		await t.pause();
		expect(t.scripts.count("listen")).toBe(0);
		t.sessions.length = 0;
		t.session();
		await t.listening();
		expect(t.scripts.count("listen")).toBe(1);
		expect((await t.claude.view(t.id)).listening).toBe(true);
		t.sessions.length = 0;
		t.claude.reconcile();
		expect(t.scripts.live()).toEqual([]);
		expect(t.claude.status(t.id)).toBe("away");
		await t.pause();
		expect(t.scripts.count("listen")).toBe(1);
	});

	it.each([
		[
			"a refused password",
			{ signIn: "password" as const, passwordRefusedAt: 1 },
		],
		["a host key nobody trusted", { hostKey: null }],
		[
			"a changed host key",
			{ lastOk: false, lastText: `web-02 ${HOST_KEY_CHANGED_WORDS}.` },
		],
	])("asks nothing of a server with %s", async (_what, patch) => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.set(patch);
		const before = t.scripts.calls.length;
		t.session();
		t.claude.reconcile();
		await t.pause();
		const view = await t.claude.view(t.id);
		expect(view.note).toMatch(/until its sign-in is settled/);
		await expect(t.claude.update(t.id, WHO)).rejects.toThrow(
			/sign-in is settled/,
		);
		expect(t.scripts.calls).toHaveLength(before);
	});

	it("asks nothing through a jump host whose password was refused", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		const jump = await t.bastion();
		t.set({ jumpId: jump.id });
		t.store.update(jump.id, { passwordRefusedAt: 1 });
		const before = t.scripts.calls.length;
		t.session();
		t.claude.reconcile();
		await t.pause();
		expect(t.scripts.calls).toHaveLength(before);
	});

	it("tries a server whose host key changed once and not again", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.scripts.failure = `web-02 ${HOST_KEY_CHANGED_WORDS}.`;
		const before = t.scripts.calls.length;
		t.session();
		t.claude.reconcile();
		await t.pause();
		t.claude.reconcile();
		await t.pause();
		expect(t.scripts.calls).toHaveLength(before + 1);
	});

	it.each([
		["it has a new address", () => ({ address: "192.168.1.99" })],
		["it has a new port", () => ({ port: 2222 })],
		["a login worked since", (at: number) => ({ lastOk: true, lastAt: at })],
	])(
		"tries a server whose host key had changed again once %s",
		async (_what, patch) => {
			const t = await setup();
			await t.claude.enable(t.id, WHO);
			t.scripts.failure = `web-02 ${HOST_KEY_CHANGED_WORDS}.`;
			t.session();
			t.claude.reconcile();
			await t.pause();
			t.scripts.failure = undefined;
			t.claude.drop(t.id);
			t.claude.reconcile();
			await t.pause();
			expect((await t.claude.view(t.id)).note).toMatch(/sign-in is settled/);
			t.clock.now += 1_000;
			// the same trusted key as before
			t.set(patch(t.clock.now));
			await t.listening();
			expect((await t.claude.view(t.id)).listening).toBe(true);
		},
	);

	it("takes a sleeping server as normal: tries again, asks nothing else, notes nothing", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.scripts.failure = "web-02 did not answer";
		const before = t.scripts.calls.length;
		const rows = t.pluginRows().length;
		const last = t.store.require(t.id).lastOk;
		t.session();
		t.claude.reconcile();
		await vi.waitFor(() =>
			expect(t.scripts.calls.length - before).toBeGreaterThan(2),
		);
		expect(new Set(t.scripts.calls.slice(before).map((c) => c.kind))).toEqual(
			new Set(["listen"]),
		);
		expect((await t.claude.view(t.id)).note).toMatch(
			/did not answer. neod tries again/,
		);
		expect(t.store.require(t.id).lastOk).toBe(last);
		expect(t.pluginRows()).toHaveLength(rows);
	});

	const silent = { state: "silent" };

	it("starts no listener while the session list has the server as silent, and one at once when it answers", async () => {
		// no reconnect of the hub's own clock comes into this test
		const t = await setup({ reconnectMs: [60_000] });
		await t.claude.enable(t.id, WHO);
		const before = t.scripts.calls.length;
		t.session({ answering: silent });
		t.claude.reconcile();
		await t.pause();
		expect(t.scripts.calls).toHaveLength(before);
		expect((await t.claude.view(t.id)).note).toMatch(/does not answer/);
		delete t.sessions[0]?.answering;
		await t.listening();
		expect(t.scripts.count("listen")).toBe(1);
	});

	it("does not reconnect to a server that went silent, and asks it nothing about a session", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.session();
		await t.listening();
		await vi.waitFor(() => expect(t.scripts.count("spool")).toBe(1));
		Object.assign(t.sessions[0] ?? {}, { answering: silent });
		expect(await t.claude.state(t.id, TERMINAL)).toBe("none");
		expect(t.scripts.count("roster")).toBe(0);
		t.claude.reconcile();
		t.scripts.live()[0]?.cut();
		await t.pause();
		expect(t.scripts.count("listen")).toBe(1);
		delete t.sessions[0]?.answering;
		await t.listening();
		expect(t.scripts.count("listen")).toBe(2);
	});

	describe("when the owner is there", () => {
		/** Cut off with the session list saying silent: without the owner nothing is tried until that changes. */
		async function asleep() {
			// only the owner's doing brings a try into this test
			const t = await setup({ reconnectMs: [60_000] });
			await t.claude.enable(t.id, WHO);
			t.session({ answering: silent });
			t.claude.reconcile();
			await t.pause();
			expect(t.scripts.count("listen")).toBe(0);
			return t;
		}

		it("tries a silent server at once when its chat is opened, and has the session list ask again", async () => {
			const t = await asleep();
			t.claude.wake(t.id, "look");
			await vi.waitFor(() => expect(t.claude.status(t.id)).toBe("on"));
			expect(t.scripts.count("listen")).toBe(1);
			expect(t.scripts.shared).toContain(`connect ${t.id}`);
			expect(t.answered).toEqual([t.id]);
		});

		it("takes a look only as the first after a while: the page that stands open asks by itself", async () => {
			const t = await asleep();
			t.scripts.failure = "web-02 did not answer";
			const tries = () =>
				t.scripts.shared.filter((s) => s === `connect ${t.id}`).length;
			t.claude.wake(t.id, "look");
			await t.pause();
			expect(tries()).toBe(1);
			// the page asks again every 15 s
			for (let i = 0; i < 4; i++) {
				t.clock.now += 15_000;
				t.claude.wake(t.id, "look");
				await t.pause(30);
			}
			expect(tries()).toBe(1);
			// closed and opened again
			t.clock.now += 40_000;
			t.claude.wake(t.id, "look");
			await t.pause();
			expect(tries()).toBe(2);
		});

		it("tries for a press at most every 15 s", async () => {
			const t = await asleep();
			t.scripts.failure = "web-02 did not answer";
			const tries = () =>
				t.scripts.shared.filter((s) => s === `connect ${t.id}`).length;
			t.claude.wake(t.id, "press");
			await t.pause();
			t.clock.now += 5_000;
			t.claude.wake(t.id, "press");
			await t.pause();
			expect(tries()).toBe(1);
			t.clock.now += 11_000;
			t.claude.wake(t.id, "press");
			await t.pause();
			expect(tries()).toBe(2);
		});

		it.each([
			[
				"a changed host key",
				{ lastOk: false, lastText: HOST_KEY_CHANGED_WORDS },
			],
			["no trusted host key", { hostKey: null }],
		])(
			"never tries a server with %s, whatever the owner does",
			async (_, patch) => {
				const t = await asleep();
				t.set(patch);
				const before = t.scripts.shared.length;
				t.claude.wake(t.id, "look");
				t.claude.wake(t.id, "press");
				await t.pause();
				expect(t.scripts.count("listen")).toBe(0);
				expect(
					t.scripts.shared.slice(before).filter((s) => s.startsWith("connect")),
				).toEqual([]);
			},
		);

		it("does nothing for a server whose switch is off", async () => {
			const t = await setup();
			t.session();
			t.claude.reconcile();
			t.claude.wake(t.id, "press");
			await t.pause();
			expect(t.scripts.calls).toEqual([]);
			expect(t.scripts.shared).toEqual([]);
		});
	});

	it("says the switch without asking the server, when only that is wanted", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.claude.drop(t.id);
		const before = t.scripts.calls.length;
		expect(await t.claude.view(t.id, { look: false })).toMatchObject({
			on: true,
			left: false,
			check: null,
		});
		expect(t.scripts.calls).toHaveLength(before);
	});

	it("answers the details of a silent server at once, without asking it", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.claude.drop(t.id);
		t.session({ answering: silent });
		const before = t.scripts.calls.length;
		expect(await t.claude.view(t.id)).toMatchObject({
			on: true,
			check: null,
			listening: false,
			note: "web-02 does not answer. neod looks again when it does.",
		});
		expect(t.scripts.calls).toHaveLength(before);
	});

	it("looks at what runs there at most once a minute for an open tab", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.session();
		await t.listening();
		expect(await t.claude.state(t.id, TERMINAL)).toBe("busy");
		t.clock.now += 30_000;
		expect(await t.claude.state(t.id, TERMINAL)).toBe("busy");
		expect(t.scripts.count("roster")).toBe(1);
		t.clock.now += 31_000;
		expect(await t.claude.state(t.id, TERMINAL)).toBe("busy");
		expect(t.scripts.count("roster")).toBe(2);
	});

	// with no message switched on there is no push loop to look again after an event
	it("looks again at once after a Claude started or ended there, and after no other event", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.session();
		await t.listening();
		await vi.waitFor(() => expect(t.claude.hub.pluginTrusted(t.id)).toBe(true));
		let n = 0;
		const heard = async (event: string) => {
			n += 1;
			t.scripts
				.live()[0]
				?.say(
					`e ${n} ${JSON.stringify({ v: 1, at: Math.floor(t.clock.now / 1000), event, session: OTHER, pane: "%1", tmux: "/tmp/tmux-1000/neo,77,0" })}`,
				);
			await vi.waitFor(() =>
				expect(t.scripts.live()[0]?.said()).toContain(`a ${n} ok`),
			);
		};
		const looks = async () => {
			await t.claude.state(t.id, TERMINAL);
			return t.scripts.count("roster");
		};
		expect(await looks()).toBe(1);
		await heard("UserPromptSubmit");
		expect(await looks()).toBe(1);
		await heard("SessionStart");
		expect(await looks()).toBe(2);
		await heard("SessionEnd");
		expect(await looks()).toBe(3);
	});

	it("drains what was spooled after a connect, and again after a reconnect", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.session();
		await t.listening();
		await vi.waitFor(() => expect(t.scripts.count("spool")).toBe(1));
		t.scripts.live()[0]?.say("garbage");
		t.claude.drop(t.id);
		await t.listening();
		await vi.waitFor(() => expect(t.scripts.count("listen")).toBe(2));
		await vi.waitFor(() => expect(t.scripts.count("spool")).toBe(2));
	});

	it("starts the listener afresh when the way to the server changes", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.session();
		await t.listening();
		const first = t.scripts.listeners[0];
		t.set({ port: 2222 });
		t.claude.reconcile();
		expect(first?.killed).toBe(true);
		await vi.waitFor(() => expect(t.scripts.live()).toHaveLength(1));
	});

	/** Holds the answer of the next call of a kind until it is let go. */
	const hold = (scripts: Scripts, kind: Kind) => {
		let go: () => void = () => {};
		scripts.held = {
			kind,
			until: new Promise<void>((resolve) => {
				go = resolve;
			}),
		};
		return () => go();
	};

	it("does not take a listener that was starting to the old address for the new one", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.session();
		const go = hold(t.scripts, "listen");
		t.claude.reconcile();
		await vi.waitFor(() => expect(t.scripts.listeners).toHaveLength(1));
		t.set({ address: "192.168.1.99" });
		t.claude.reconcile();
		go();
		await vi.waitFor(() => expect(t.scripts.listeners).toHaveLength(2));
		await vi.waitFor(() => expect(t.claude.status(t.id)).toBe("on"));
		expect(t.scripts.listeners.map((l) => l.killed)).toEqual([true, false]);
	});

	it("does not keep what was found at the old address while the address changed", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.claude.drop(t.id);
		const before = t.scripts.count("check");
		const go = hold(t.scripts, "check");
		const looking = t.claude.view(t.id);
		await vi.waitFor(() => expect(t.scripts.count("check")).toBe(before + 1));
		t.set({ address: "192.168.1.99" });
		go();
		await looking;
		await t.claude.view(t.id);
		expect(t.scripts.count("check")).toBe(before + 2);
	});

	it("off: stops the listener and removes plugin and state folder", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.session();
		await t.listening();
		const view = await t.claude.disable(t.id, WHO);
		expect(view).toMatchObject({ on: false, left: false, listening: false });
		expect(t.scripts.live()).toEqual([]);
		const removal = t.scripts.calls.find((c) => c.kind === "remove")?.script;
		expect(removal).toContain('rm -rf -- "$h/.local/state/neo/claude"');
		expect(t.pluginRows().at(-1)).toMatchObject({
			action: "claude.plugin.remove",
			detail: { outcome: "removed" },
		});
		t.claude.reconcile();
		await t.pause();
		expect(t.scripts.live()).toEqual([]);
	});

	it("off with the server away: off in neod at once, and the card knows what stays there", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.scripts.failure = "web-02 did not answer";
		const view = await t.claude.disable(t.id, WHO);
		expect(view).toMatchObject({ on: false, left: true, check: null });
		expect(t.pluginRows().at(-1)).toMatchObject({
			detail: { outcome: "failed" },
		});
		t.scripts.failure = undefined;
		expect(await t.claude.disable(t.id, WHO)).toMatchObject({
			on: false,
			left: false,
		});
		expect(t.scripts.installed.size).toBe(0);
	});

	it("off where the plugin was there before: the listener stops, plugin and state folder stay, and it says so", async () => {
		const t = await setup();
		// this host, a machine or another neod installed it for the same account
		t.scripts.installed.add(t.id);
		await t.claude.enable(t.id, WHO);
		// switching on twice does not make it neod's own
		await t.claude.enable(t.id, WHO);
		t.session();
		await t.listening();
		const view = await t.claude.disable(t.id, WHO);
		expect(view).toMatchObject({ on: false, left: false, listening: false });
		expect(view.note).toMatch(/so it stays there with its state folder/);
		expect(t.scripts.live()).toEqual([]);
		expect(t.pluginRows().at(-1)).toMatchObject({
			action: "claude.plugin.remove",
			detail: { outcome: "kept" },
		});
		await t.claude.disable(t.id, WHO);
		await t.claude.enable(t.id, WHO);
		await t.claude.disable(t.id, WHO);
		expect(t.scripts.count("remove")).toBe(0);
		expect(t.scripts.installed.has(t.id)).toBe(true);
	});

	it("still removes a plugin it installed itself after it was switched on twice", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		await t.claude.enable(t.id, WHO);
		await t.claude.disable(t.id, WHO);
		expect(t.scripts.count("remove")).toBe(1);
	});

	it("offers no removal when the install over another's plugin failed", async () => {
		const t = await setup();
		t.scripts.installed.add(t.id);
		t.scripts.installSays = "neo-cv:fail=install";
		await expect(t.claude.enable(t.id, WHO)).rejects.toThrow();
		expect(await t.claude.view(t.id)).toMatchObject({ on: false, left: false });
	});

	it("forgets the switch of a removed server", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.session();
		await t.listening();
		await t.service.remove({ id: t.id, removeKeyFromServer: false }, WHO);
		t.claude.reconcile();
		expect(t.scripts.live()).toEqual([]);
		expect(t.claude.status(t.id)).toBe("off");
		expect(
			t.db.$client
				.prepare("select value from setting where key = 'claude.servers'")
				.get(),
		).toEqual({ value: "{}" });
	});
});

async function pushing() {
	const t = await setup();
	const sent: Array<{ title: string; body: string; href: string }> = [];
	await t.claude.enable(t.id, WHO);
	t.session();
	await t.listening();
	await vi.waitFor(() => expect(t.claude.hub.pluginTrusted(t.id)).toBe(true));
	let confirm: ((o: never) => Promise<boolean>) | undefined;
	const loop = new NotifyLoop({
		notifier: new ClaudeNotifier({
			notify: {
				send: (async (message: (typeof sent)[number]) => {
					sent.push(message);
				}) as never,
				eventOn: () => true,
				deviceCount: () => 1,
			},
			watched: () => false,
			confirmWaiting: (o) => confirm?.(o as never) ?? Promise.resolve(true),
			serverName: (target) => t.claude.nameOf(target),
			limits: { waitGraceMs: 10 },
		}),
		roster: t.claude.roster,
		events: t.claude.hub,
		sessions: () => t.sessions.map((s) => ({ ...s, name: "work" })),
		isMachine: async () => false,
		server: (target) => t.claude.status(target),
		enabled: () => true,
		read: async () => null,
		limits: { refreshGapMs: 0 },
	});
	confirm = (o) => loop.confirmWaiting(o);
	cleanup.unshift(() => loop.stop());
	await loop.tick();
	let n = 0;
	const event = (session: string, name: string, pane = "%0") => {
		n += 1;
		t.scripts
			.live()[0]
			?.say(
				`e ${n} ${JSON.stringify({ v: 1, at: Math.floor(t.clock.now / 1000), event: name, session, pane, tmux: "/tmp/tmux-1000/neo,77,0" })}`,
			);
		return n;
	};
	return { ...t, sent, loop, event };
}

describe("the chat view of a saved server", () => {
	const ask = (t: Awaited<ReturnType<typeof setup>>) =>
		t.claude.runScript({ target: t.id, script: "echo chat" });
	const read = (t: Awaited<ReturnType<typeof setup>>) =>
		t.claude.readTranscript({ target: t.id, path: "/p", from: 0, maxBytes: 1 });

	it("asks nothing while the switch is off, and nothing while neod holds no connection", async () => {
		const t = await setup();
		t.session();
		await expect(ask(t)).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(read(t)).rejects.toMatchObject({ code: "FORBIDDEN" });
		await t.claude.enable(t.id, WHO);
		t.sessions.length = 0;
		t.claude.reconcile();
		t.scripts.shared = [];
		// switched on, and no session holds the server: nothing is started for a view
		await expect(ask(t)).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(read(t)).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(t.scripts.runScript).not.toHaveBeenCalled();
		expect(t.scripts.readClaudeTranscript).not.toHaveBeenCalled();
		expect(t.scripts.shared).toEqual([]);
		expect(await t.claude.probe(t.id, TERMINAL)).toEqual({
			present: false,
			state: "none",
		});
	});

	it("holds the server, connects before the listener, and asks over that hold only", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.session();
		await t.listening();
		expect(t.scripts.shared).toEqual([`hold ${t.id}`, `connect ${t.id}`]);
		await ask(t);
		await read(t);
		expect(t.scripts.runScript).toHaveBeenCalledWith(
			expect.objectContaining({ target: t.id, savedServer: true }),
		);
		expect(t.scripts.readClaudeTranscript).toHaveBeenCalledWith(
			expect.objectContaining({ target: t.id, savedServer: true }),
		);
		expect(await t.claude.probe(t.id, TERMINAL)).toEqual({
			present: true,
			state: "busy",
		});
		// the last session ends: the hold goes, and with it the chat
		t.sessions.length = 0;
		t.claude.reconcile();
		expect(t.scripts.shared.at(-1)).toBe(`release ${t.id}`);
		await expect(ask(t)).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	it("lets the connection go when the way to the server changes", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.session();
		await t.listening();
		t.set({ port: 2222 });
		t.claude.reconcile();
		expect(t.scripts.shared).toContain(`reset ${t.id}`);
	});

	it.each([
		[
			"a refused password",
			{ signIn: "password" as const, passwordRefusedAt: 1 },
		],
		["a host key nobody trusted", { hostKey: null }],
		[
			"a changed host key",
			{ lastOk: false, lastText: `web-02 ${HOST_KEY_CHANGED_WORDS}.` },
		],
	])("asks nothing for the chat of a server with %s", async (_what, patch) => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.session();
		await t.listening();
		t.set(patch);
		await expect(ask(t)).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(read(t)).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(t.scripts.runScript).not.toHaveBeenCalled();
		expect(t.scripts.readClaudeTranscript).not.toHaveBeenCalled();
	});

	it("says of a session neod keeps that it has no Claude, and of a silent server that it is away", async () => {
		const t = await setup();
		await t.claude.enable(t.id, WHO);
		t.session();
		await t.listening();
		Object.assign(t.sessions[0] ?? {}, { kept: true });
		expect(await t.claude.probe(t.id, TERMINAL)).toEqual({
			present: false,
			state: "none",
		});
		Object.assign(t.sessions[0] ?? {}, {
			kept: false,
			answering: { state: "silent" },
		});
		const asked = t.scripts.calls.length;
		expect(await t.claude.probe(t.id, TERMINAL)).toEqual({
			present: false,
			state: "unreachable",
		});
		expect(t.scripts.calls).toHaveLength(asked);
	});
});

describe("state and push from a saved server", () => {
	it("says that Claude needs you, with the server's name, and opens the terminal", async () => {
		const t = await pushing();
		t.scripts.status = "waiting";
		const n = t.event(SID, "PermissionRequest");
		await vi.waitFor(() => expect(t.sent).toHaveLength(1));
		expect(t.scripts.live()[0]?.said()).toContain(`a ${n} ok`);
		expect(t.sent[0]).toMatchObject({
			title: "Claude Code needs you",
			body: "work on web-02 shows a permission prompt.",
			href: `/terminal/${TERMINAL}?view=chat`,
		});
		expect(await t.claude.state(t.id, TERMINAL)).toBe("waiting");
		// a session that does not run on this server
		expect(await t.claude.state(t.id, "zzzzzzzzzz")).toBe("none");
	});

	it("counts no event of a session neod does not run there", async () => {
		const t = await pushing();
		t.event(OTHER, "PermissionRequest", "%9");
		await t.pause(150);
		expect(t.sent).toEqual([]);
		expect(t.claude.hub.hookState(t.id, SID)).toBeUndefined();
		expect(await t.claude.state(t.id, TERMINAL)).toBe("busy");
		// and a server speaks for itself only: nothing of it reaches another target's link
		expect(t.claude.hub.hookState("srv-00000000", OTHER)).toBeUndefined();
	});

	it("says nothing any more once switched off, and keeps what it knew while the server sleeps", async () => {
		const t = await pushing();
		t.scripts.status = "waiting";
		t.event(SID, "PermissionRequest");
		await vi.waitFor(() => expect(t.sent).toHaveLength(1));
		const stands = () =>
			t.loop.confirmWaiting({
				target: t.id,
				terminalId: TERMINAL,
				claudeSession: SID,
			});
		t.scripts.failure = "web-02 did not answer";
		t.claude.drop(t.id);
		const before = t.scripts.calls.length;
		await t.loop.tick();
		// the last word stands, and nothing is asked
		expect(await stands()).toBe(true);
		expect(t.scripts.calls).toHaveLength(before);
		t.scripts.failure = undefined;
		await t.claude.disable(t.id, WHO);
		expect(await stands()).toBe(false);
	});
});
