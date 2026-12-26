import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import {
	type Api,
	bridgeState,
	COMMANDS_CHECK_MS,
	CONFIG_REREAD_MS,
	DEFAULT_COMMANDS,
	MAX_COMMANDS,
	MOD_VERSION,
	NEVER_COMMANDS,
	PANEL_COMMANDS,
	parseConfig,
	parseIncoming,
	register,
	resetBridge,
	sanitizeText,
} from "./mod/hooks/register.js";

// The neo bridge mod against a hand-made `$`: a fake clock whose timers the test fires, a fake engine (status, draft) and a
// fake neo behind http.fetch. The real engine runs the same mod in `claude plugin test` (mod/tests) and in harness/live-mod.mjs.

const TOKEN = "t".repeat(32);
const CONFIG = {
	v: 1,
	socket: "/run/neo/bridge.sock",
	token: TOKEN,
	commands: ["forecast", "plugin:forecast", "login", "Bad Name"],
};

type Timer = {
	ms: number;
	fn: () => void;
	cancelled: boolean;
	cancel: () => void;
};
interface Host {
	$: Api;
	timers: Timer[];
	status: { value: string | undefined };
	draft: { value: string };
	inbox: unknown[][];
	posts: {
		url: string;
		headers: Record<string, string>;
		socketPath?: string;
		body: {
			acks: { id: string; outcome: string; text?: string }[];
			state: string;
			mod?: string;
			turn?: boolean;
			commands?: {
				name: string;
				description: string;
				source: string;
				plugin?: string;
			}[];
		};
	}[];
	submitted: { text: string; asUser?: boolean }[];
	ran: { command: string; args: string }[];
	failFetch: { value: boolean };
	submit: { impl: (a: { text: string; asUser?: boolean }) => Promise<unknown> };
	run: {
		impl: (a: {
			command: string;
			args: string;
		}) => Promise<{ text?: string } | undefined>;
	};
	registerFails: { value: boolean };
	fetchStatus: { value: number };
	home: { value: string | undefined };
	reads: { count: number };
	aborted: { turnId: string }[];
	abort: { impl: (a: { turnId: string }) => Promise<void> };
	commandList: {
		value: {
			name: string;
			description: string;
			source: string;
			plugin?: string;
		}[];
	};
	handlers: Map<
		string,
		{ matcher?: Record<string, unknown>; fn: (...a: never[]) => unknown }[]
	>;
	now: { value: number };
	tick: () => Promise<void>;
	pending: () => Timer[];
	start: () => Promise<void>;
	runCommand: (name: string) => Promise<unknown>;
	fire: (event: string, e: unknown) => Promise<unknown>;
	advance: (ms: number) => void;
}

const flush = async () => {
	for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};

function makeHost(config: unknown = CONFIG): Host {
	const h = {
		timers: [] as Timer[],
		status: { value: "idle" as string | undefined },
		draft: { value: "" },
		inbox: [] as unknown[][],
		posts: [] as Host["posts"],
		submitted: [] as Host["submitted"],
		ran: [] as Host["ran"],
		failFetch: { value: false },
		registerFails: { value: false },
		fetchStatus: { value: 200 },
		home: { value: "/home/x" as string | undefined },
		reads: { count: 0 },
		aborted: [] as { turnId: string }[],
		abort: {
			impl: async (a: { turnId: string }) => void h.aborted.push(a),
		},
		commandList: {
			value: [] as {
				name: string;
				description: string;
				source: string;
				plugin?: string;
			}[],
		},
		now: { value: 1_000_000 },
		handlers: new Map() as Host["handlers"],
		submit: {
			impl: async (a: { text: string; asUser?: boolean }) =>
				void h.submitted.push(a),
		},
		run: {
			impl: async (a: { command: string; args: string }) => {
				h.ran.push(a);
				return { text: `ran ${a.command}` };
			},
		},
	};
	const $: Api = {
		env: {
			get: async (name: string) =>
				name === "NEO_BRIDGE_CONFIG" ? "/cfg/bridge.json" : h.home.value,
		},
		fs: {
			read: async () => {
				h.reads.count += 1;
				return JSON.stringify(config);
			},
		},
		http: {
			fetch: async (url, init) => {
				if (h.failFetch.value) throw new Error("connect ENOENT");
				h.posts.push({
					url,
					headers: init.headers as Record<string, string>,
					socketPath: init.socketPath as string | undefined,
					body: JSON.parse(init.body as string),
				});
				if (h.fetchStatus.value !== 200)
					return { status: h.fetchStatus.value, ok: false, text: "{}" };
				return {
					status: 200,
					ok: true,
					text: JSON.stringify({ v: 1, messages: h.inbox.shift() ?? [] }),
				};
			},
		},
		clock: {
			now: async () => h.now.value,
			after: (ms, fn) => {
				const t: Timer = {
					ms,
					fn,
					cancelled: false,
					cancel: () => {
						t.cancelled = true;
					},
				};
				h.timers.push(t);
				return t;
			},
		},
		session: {
			info: async () => ({
				state: h.status.value ? { status: h.status.value } : undefined,
			}),
			id: async () => "11111111-1111-4111-8111-111111111111",
		},
		turn: { abort: (a) => h.abort.impl(a) },
		prompt: {
			read: async () => ({ text: h.draft.value }),
			submit: (a) => h.submit.impl(a),
		},
		command: {
			list: async () => h.commandList.value,
			register: async () => {
				if (h.registerFails.value)
					throw new Error('"/neo-status" refused: taken');
			},
			run: (a) => h.run.impl(a),
		},
	};
	const on = ((event: string, a: unknown, b?: unknown) => {
		const list = h.handlers.get(event) ?? [];
		list.push(
			typeof a === "function"
				? { fn: a as never }
				: { matcher: a as Record<string, unknown>, fn: b as never },
		);
		h.handlers.set(event, list);
		return { catch: () => undefined };
	}) as never;
	register(on);
	const pending = () => h.timers.filter((t) => !t.cancelled);
	const passThrough = async (e: unknown) => e;
	return {
		...h,
		$,
		pending,
		async tick() {
			const t = pending()[0];
			if (!t) throw new Error("no timer pending");
			t.cancelled = true;
			h.now.value += t.ms;
			t.fn();
			await flush();
		},
		async start() {
			const fn = h.handlers.get("session.start")?.[0]?.fn as unknown as (
				$: Api,
				e: unknown,
				n: typeof passThrough,
			) => Promise<unknown>;
			await fn($, {}, passThrough);
			await flush();
		},
		async fire(event: string, e: unknown) {
			const fn = h.handlers.get(event)?.[0]?.fn as unknown as (
				$: Api,
				e: unknown,
				n: typeof passThrough,
			) => Promise<unknown>;
			return fn($, e, passThrough);
		},
		advance(ms: number) {
			h.now.value += ms;
		},
		async runCommand(name: string) {
			const entry = h.handlers
				.get("command.run")
				?.find((x) => x.matcher?.command === name);
			if (!entry) throw new Error(`no command.run hook for ${name}`);
			return (entry.fn as unknown as () => Promise<unknown>)();
		},
	};
}
const lastAcks = (h: Host) => h.posts.at(-1)?.body.acks ?? [];

beforeEach(() => resetBridge());

describe("what the mod can reach (the allowlist is in the source, not in a network message)", () => {
	const source = readFileSync(
		join(
			dirname(fileURLToPath(import.meta.url)),
			"mod",
			"hooks",
			"register.ts",
		),
		"utf8",
	);
	const called = [...source.matchAll(/\$\.([a-z]+)\.([a-zA-Z]+)\(/g)].map(
		(m) => `${m[1]}.${m[2]}`,
	);

	it("calls only these mods API methods: no process, no file write, no settings, no env write, no model, no MCP", () => {
		expect([...new Set(called)].sort()).toEqual([
			"clock.after",
			"clock.now",
			"command.list",
			"command.register",
			"command.run",
			"env.get",
			"fs.read",
			"http.fetch",
			"prompt.read",
			"prompt.submit",
			"session.id",
			"session.info",
			"turn.abort",
		]);
	});
	it("never reads a value from neo into an event name, a command to register or a path", () => {
		expect(source).not.toMatch(/\bon\(\s*[a-z]/); // event names are string literals
		expect(source).not.toMatch(/eval\(|new Function|import\(/);
	});
});

describe("config and message parsing", () => {
	it("accepts a socket or a URL, a long token, and keeps only safe command names", () => {
		const c = parseConfig(CONFIG);
		// the safe built-ins are always on, the owner's plugin commands are added; login is never reachable, "Bad Name" is not a name
		expect(c?.commands).toEqual([
			"usage",
			"cost",
			"context",
			"model",
			"compact",
			"clear",
			"forecast",
			"plugin:forecast",
		]);
		expect(
			parseConfig({ v: 1, url: "http://127.0.0.1:3000/", token: TOKEN }),
		).toMatchObject({ url: "http://127.0.0.1:3000", pollMs: 1500 });
		expect(parseConfig({ v: 1, token: TOKEN })?.commands).toBeUndefined();
	});
	it.each([
		["wrong version", { ...CONFIG, v: 2 }],
		["short token", { ...CONFIG, token: "short" }],
		[
			"relative socket and no url",
			{ v: 1, socket: "bridge.sock", token: TOKEN },
		],
		["a file: url", { v: 1, url: "file:///etc/passwd", token: TOKEN }],
		["not an object", "x"],
	])("rejects %s", (_n, raw) => expect(parseConfig(raw)).toBeUndefined());
	it("the safe built-ins apply when the file lists none, the hard-blocked names stay blocked whatever is listed, and the poll interval is bounded", () => {
		const c = parseConfig({ v: 1, socket: "/s", token: TOKEN, pollMs: 5 });
		expect(c?.commands).toEqual([
			"usage",
			"cost",
			"context",
			"model",
			"compact",
			"clear",
		]);
		expect(c?.pollMs).toBe(1500);
		const hard = parseConfig({
			v: 1,
			socket: "/s",
			token: TOKEN,
			commands: [
				"exit",
				"login",
				"config",
				"plugin",
				"reload-plugins",
				"quit",
				"logout",
			],
		});
		expect(hard?.commands).toEqual(c?.commands);
	});
	it("sanitizeText strips controls and escape sequences, turns CR into LF, caps the size", () => {
		expect(sanitizeText("a\u001b[201~b\r\nc\u0085d\u007f")).toBe(
			"a[201~b\n\ncd",
		);
		expect(sanitizeText("   ")).toBeUndefined();
		expect(sanitizeText("x".repeat(65_537))).toBeUndefined();
		expect(sanitizeText("tab\tok")).toBe("tab\tok");
	});
	it("parseIncoming keeps at most 5 well-formed messages and ignores the rest of the answer", () => {
		const many = Array.from({ length: 9 }, (_, i) => ({
			id: `m${i}`,
			kind: "prompt",
			text: "x",
		}));
		expect(parseIncoming({ v: 1, messages: many })).toHaveLength(5);
		expect(parseIncoming({ v: 2, messages: many })).toEqual([]);
		expect(
			parseIncoming({
				v: 1,
				messages: [{ id: "../x", kind: "prompt" }, null, 4, { kind: "prompt" }],
			}),
		).toEqual([]);
		expect(
			parseIncoming({
				v: 1,
				messages: [
					{
						id: "a",
						kind: "prompt",
						text: "t",
						extra: { evil: true },
						argv: ["rm"],
					},
				],
			}),
		).toEqual([
			{
				id: "a",
				kind: "prompt",
				text: "t",
				command: undefined,
				args: undefined,
			},
		]);
	});
});

describe("the bridge in a session", () => {
	it("starts a poll timer, polls over the socket with the bearer token and the engine's state", async () => {
		const h = makeHost();
		await h.start();
		expect(h.pending()).toHaveLength(1);
		await h.tick();
		expect(h.posts).toHaveLength(1);
		expect(h.posts[0]).toMatchObject({
			url: "http://neo.local/claude-bridge/poll",
			socketPath: "/run/neo/bridge.sock",
		});
		expect(h.posts[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
		expect(h.posts[0]?.body).toMatchObject({
			v: 1,
			session: "11111111-1111-4111-8111-111111111111",
			state: "idle",
			paused: false,
		});
		expect(h.pending()).toHaveLength(1); // the next poll is already scheduled
	});

	// a computer of the owner that neod cannot reach over ssh has no such file
	it("does nothing without a config file", async () => {
		const h = makeHost({ nope: true });
		await h.start();
		expect(h.pending()).toHaveLength(0);
		expect(h.posts).toEqual([]);
		expect(await h.runCommand("neo-status")).toEqual({
			text: "neod bridge: not configured",
		});
	});

	it("a command registration that throws does not keep the session from starting or the poll from running", async () => {
		const h = makeHost();
		h.registerFails.value = true;
		await h.start();
		expect(h.pending()).toHaveLength(1);
	});

	it("submits a prompt as the user's own words only when the session is idle and the box is empty, then acknowledges", async () => {
		const h = makeHost();
		await h.start();
		h.inbox.push([
			{ id: "m1", kind: "prompt", text: "run the tests\r\nplease" },
		]);
		await h.tick();
		expect(h.submitted).toEqual([
			{ text: "run the tests\n\nplease", asUser: true },
		]);
		await h.tick();
		expect(lastAcks(h)).toEqual([{ id: "m1", outcome: "submitted" }]);
	});

	it.each([["busy"], ["waiting"], [undefined]])(
		"holds the message while the status is %s and takes it when idle (same id)",
		async (status) => {
			const h = makeHost();
			h.status.value = status;
			await h.start();
			h.inbox.push([{ id: "m1", kind: "prompt", text: "hi" }]);
			await h.tick();
			expect(h.submitted).toEqual([]);
			h.status.value = "idle";
			h.inbox.push([{ id: "m1", kind: "prompt", text: "hi" }]);
			await h.tick(); // delivers: acks of the first poll go out with this poll
			expect(lastAcks(h).map((a) => a.outcome)).toEqual([
				`held:${status ?? "unknown"}`,
			]);
			expect(h.submitted).toEqual([{ text: "hi", asUser: true }]);
		},
	);

	it("holds the message while the owner has a draft in the prompt box", async () => {
		const h = makeHost();
		h.draft.value = "half a sen";
		await h.start();
		h.inbox.push([{ id: "m1", kind: "prompt", text: "hi" }]);
		await h.tick();
		expect(h.submitted).toEqual([]);
		await h.tick();
		expect(lastAcks(h)).toEqual([{ id: "m1", outcome: "held:draft" }]);
	});

	it("a delivered message is never submitted twice (neo re-sends it after a lost ack)", async () => {
		const h = makeHost();
		await h.start();
		h.inbox.push(
			[{ id: "m1", kind: "prompt", text: "once" }],
			[{ id: "m1", kind: "prompt", text: "once" }],
		);
		await h.tick();
		await h.tick();
		expect(h.submitted).toHaveLength(1);
		await h.tick();
		expect(h.posts.flatMap((p) => p.body.acks).map((a) => a.outcome)).toContain(
			"duplicate",
		);
	});

	it("runs only commands on the local allowlist, returns their text, and refuses everything else without calling the engine", async () => {
		const h = makeHost();
		await h.start();
		h.inbox.push([
			{ id: "c1", kind: "command", command: "/context", args: "" },
			{ id: "c2", kind: "command", command: "login", args: "" },
			{ id: "c3", kind: "command", command: "clear", args: "" },
			{ id: "c4", kind: "shell", text: "rm -rf /" },
			{ id: "c5", kind: "command", command: "usage; rm -rf /", args: "" },
		]);
		await h.tick();
		await h.tick();
		expect(h.ran).toEqual([
			{ command: "context", args: "" },
			{ command: "clear", args: "" },
		]);
		expect(lastAcks(h)).toEqual([
			{ id: "c1", outcome: "ran", text: "ran context" },
			{ id: "c2", outcome: "refused:command" },
			{ id: "c3", outcome: "ran", text: "ran clear" },
			{ id: "c4", outcome: "refused:kind" },
			{ id: "c5", outcome: "refused:command" },
		]);
	});

	it("a plugin command the owner listed runs once the session lists it; the hard-blocked ones never do, even when listed", async () => {
		const h = makeHost({
			...CONFIG,
			commands: ["forecast", "reload-plugins", "login"],
		});
		h.commandList.value = [
			{ name: "forecast", description: "f", source: "plugin" },
		];
		await h.start();
		h.inbox.push([
			{ id: "c1", kind: "command", command: "forecast", args: "7" },
			{ id: "c2", kind: "command", command: "reload-plugins", args: "" },
			{ id: "c3", kind: "command", command: "login", args: "" },
		]);
		await h.tick();
		await h.tick();
		expect(h.ran).toEqual([{ command: "forecast", args: "7" }]);
		expect(lastAcks(h).map((a) => a.outcome)).toEqual([
			"ran",
			"refused:command",
			"refused:command",
		]);
	});

	it("a listed name that is a built-in or an alias, one the session does not list, and the mod's own are refused", async () => {
		const h = makeHost({
			...CONFIG,
			commands: [
				"permissions",
				"add-dir",
				"ghost",
				"neo-status",
				"log-out",
				"forecast",
			],
		});
		h.commandList.value = [
			{ name: "permissions", description: "p", source: "builtin" },
			{ name: "add-dir", description: "a", source: "builtin" },
			{ name: "neo-status", description: "s", source: "plugin" },
			{ name: "forecast", description: "f", source: "plugin" },
		];
		await h.start();
		h.inbox.push([
			{ id: "c1", kind: "command", command: "permissions", args: "" },
			{ id: "c2", kind: "command", command: "add-dir", args: "" },
			{ id: "c3", kind: "command", command: "ghost", args: "" },
			{ id: "c4", kind: "command", command: "neo-status", args: "" },
			{ id: "c5", kind: "command", command: "log-out", args: "" },
		]);
		await h.tick();
		await h.tick();
		expect(h.ran).toEqual([]);
		expect(lastAcks(h).map((a) => a.outcome)).toEqual(
			Array(5).fill("refused:command"),
		);
	});

	it("a name the session did not list at all is refused, and so is a config that lists the mod's own commands", async () => {
		const h = makeHost({ ...CONFIG, commands: ["forecast", "neo-pause"] });
		await h.start(); // the engine lists nothing
		h.inbox.push([
			{ id: "c1", kind: "command", command: "forecast", args: "" },
		]);
		await h.tick();
		await h.tick();
		expect(lastAcks(h)[0]?.outcome).toBe("refused:command");
		expect(
			parseConfig({ ...CONFIG, commands: ["neo-pause", "neo:x"] })?.commands,
		).toEqual(DEFAULT_COMMANDS);
	});

	it("never sends a command that opens a panel: /usage, /cost, a bare /model", async () => {
		const h = makeHost();
		await h.start();
		h.inbox.push([
			{ id: "c1", kind: "command", command: "usage", args: "" },
			{ id: "c2", kind: "command", command: "cost", args: "" },
			{ id: "c3", kind: "command", command: "model", args: "  " },
			{ id: "c4", kind: "command", command: "model", args: "haiku" },
		]);
		await h.tick();
		await h.tick();
		expect(h.ran).toEqual([{ command: "model", args: "haiku" }]);
		expect(lastAcks(h).map((a) => a.outcome)).toEqual([
			"refused:panel",
			"refused:panel",
			"refused:panel",
			"ran",
		]);
	});

	it("refuses a prompt that starts with / or !, and arguments of more than 500 characters or two lines", async () => {
		const h = makeHost();
		await h.start();
		h.inbox.push([
			{ id: "m1", kind: "prompt", text: "/compact" },
			{ id: "m2", kind: "prompt", text: "  !ls" },
			{ id: "c1", kind: "command", command: "context", args: "x".repeat(501) },
			{ id: "c2", kind: "command", command: "context", args: "a\nb" },
			{ id: "c3", kind: "command", command: "context", args: "x".repeat(500) },
		]);
		await h.tick();
		await h.tick();
		expect(h.submitted).toEqual([]);
		expect(h.ran).toEqual([{ command: "context", args: "x".repeat(500) }]);
		expect(lastAcks(h).map((a) => a.outcome)).toEqual([
			"refused:text",
			"refused:text",
			"refused:text",
			"refused:text",
			"ran",
		]);
	});

	it("caps the command output it sends back", async () => {
		const h = makeHost();
		h.run.impl = async () => ({ text: "y".repeat(50_000) });
		await h.start();
		h.inbox.push([{ id: "c1", kind: "command", command: "context", args: "" }]);
		await h.tick();
		await h.tick();
		expect(lastAcks(h)[0]?.text).toHaveLength(8000);
	});

	it("never throws: an engine call that fails becomes an acknowledgement and the loop goes on", async () => {
		const h = makeHost();
		h.submit.impl = async () => {
			throw new Error(
				"the session was stopped and nobody has sent input since",
			);
		};
		await h.start();
		h.inbox.push([{ id: "m1", kind: "prompt", text: "x" }]);
		await h.tick();
		await h.tick();
		expect(lastAcks(h)[0]?.outcome).toMatch(/^error:the session was stopped/);
		expect(h.pending()).toHaveLength(1);
	});

	it("an engine call that never answers is reported as unconfirmed after its deadline", async () => {
		const h = makeHost();
		h.submit.impl = () => new Promise(() => undefined);
		await h.start();
		h.inbox.push([{ id: "m1", kind: "prompt", text: "x" }]);
		await h.tick(); // poll; the submit waits on its 30 s timer
		const deadline = h.pending().find((t) => t.ms === 30_000);
		expect(deadline).toBeDefined();
		deadline?.fn();
		await flush();
		await h.tick();
		await h.tick();
		expect(h.posts.flatMap((p) => p.body.acks)).toContainEqual({
			id: "m1",
			outcome: "unconfirmed",
		});
	});

	it("a command that waits for the owner (a panel) is unconfirmed after 15 s and the polls go on", async () => {
		const h = makeHost();
		h.run.impl = () => new Promise(() => undefined);
		await h.start();
		h.inbox.push([{ id: "m1", kind: "command", command: "context", args: "" }]);
		await h.tick(); // polled; the command waits on its timer
		const deadline = h.pending().find((t) => t.ms === 15_000);
		expect(deadline).toBeDefined();
		deadline?.fn();
		await flush();
		await h.tick();
		await h.tick();
		expect(h.posts.flatMap((p) => p.body.acks)).toContainEqual({
			id: "m1",
			outcome: "unconfirmed",
		});
		expect(h.pending()).toHaveLength(1);
	});

	it("a compaction gets two minutes", async () => {
		const h = makeHost();
		h.run.impl = () => new Promise(() => undefined);
		await h.start();
		h.inbox.push([{ id: "m1", kind: "command", command: "compact", args: "" }]);
		await h.tick();
		expect(h.pending().some((t) => t.ms === 120_000)).toBe(true);
		expect(h.pending().some((t) => t.ms === 15_000)).toBe(false);
	});

	it("/clear is answered by the end of the session it ends, even when the engine never answers the run", async () => {
		const h = makeHost();
		h.run.impl = () => new Promise(() => undefined);
		await h.start();
		h.inbox.push([{ id: "m1", kind: "command", command: "clear", args: "" }]);
		await h.tick(); // the run starts and waits
		await h.fire("session.end", { reason: "clear" });
		await flush();
		await h.tick();
		await h.tick();
		expect(h.posts.flatMap((p) => p.body.acks)).toContainEqual({
			id: "m1",
			outcome: "ran",
			text: "",
		});
		// the polls went on
		expect(h.pending()).toHaveLength(1);
	});

	it("neo down: backs off up to 5 s, keeps its acknowledgements, recovers", async () => {
		const h = makeHost();
		await h.start();
		h.inbox.push([{ id: "m1", kind: "prompt", text: "x" }]);
		await h.tick(); // delivered; the ack waits for the next poll
		h.failFetch.value = true;
		const delays: number[] = [];
		for (let i = 0; i < 9; i++) {
			await h.tick();
			delays.push(h.pending()[0]?.ms ?? 0);
		}
		expect(delays.slice(0, 4)).toEqual([3000, 5000, 5000, 5000]);
		expect(Math.max(...delays)).toBe(5_000);
		expect(await h.runCommand("neo-status")).toMatchObject({
			text: expect.stringContaining("not connected"),
		});
		h.failFetch.value = false;
		await h.tick();
		expect(lastAcks(h)).toEqual([{ id: "m1", outcome: "submitted" }]);
		expect(h.pending()[0]?.ms).toBe(1500);
	});

	it("/neo-pause holds everything until /neo-resume", async () => {
		const h = makeHost();
		await h.start();
		await h.runCommand("neo-pause");
		h.inbox.push([{ id: "m1", kind: "prompt", text: "x" }]);
		await h.tick();
		expect(h.submitted).toEqual([]);
		await h.runCommand("neo-resume");
		h.inbox.push([{ id: "m1", kind: "prompt", text: "x" }]);
		await h.tick();
		expect(h.submitted).toHaveLength(1);
	});

	it("at most 20 submissions a minute", async () => {
		const h = makeHost();
		await h.start();
		for (let n = 0; n < 5; n++)
			h.inbox.push(
				Array.from({ length: 5 }, (_, i) => ({
					id: `m${n}${i}`,
					kind: "prompt",
					text: "x",
				})),
			);
		for (let n = 0; n < 5; n++) {
			h.now.value -= 1500; // the poll interval is part of the same minute
			await h.tick();
		}
		expect(h.submitted.length).toBe(20);
	});

	it("/clear ends the session but not the loop: no session.start follows, so the timer must survive", async () => {
		const h = makeHost();
		await h.start();
		const end = h.handlers.get("session.end")?.[0]?.fn as unknown as (
			$: Api,
			e: unknown,
			n: (e: unknown) => unknown,
		) => Promise<unknown>;
		await end(h.$, { reason: "clear" }, async (e) => e);
		expect(h.pending()).toHaveLength(1);
		await h.tick();
		expect(h.posts).toHaveLength(1);
	});

	it("session.end (exit, unload) cancels the timer and a late timer does nothing", async () => {
		const h = makeHost();
		await h.start();
		const timer = h.pending()[0] as Timer;
		const end = h.handlers.get("session.end")?.[0]?.fn as unknown as (
			$: Api,
			e: unknown,
			n: (e: unknown) => unknown,
		) => Promise<unknown>;
		await end(h.$, { reason: "prompt_input_exit" }, async (e) => e);
		expect(timer.cancelled).toBe(true);
		timer.fn();
		await flush();
		expect(h.posts).toHaveLength(0);
		expect(bridgeState.config).toBeUndefined();
	});

	it("a second session.start (a /reload-plugins) replaces the timer instead of doubling it", async () => {
		const h = makeHost();
		await h.start();
		await h.start();
		expect(h.pending()).toHaveLength(1);
	});

	it("the token only ever travels in the Authorization header", async () => {
		const h = makeHost();
		await h.start();
		h.inbox.push([{ id: "c1", kind: "command", command: "usage", args: "" }]);
		await h.tick();
		await h.tick();
		for (const p of h.posts)
			expect(JSON.stringify(p.body)).not.toContain(TOKEN);
	});
});

describe("what the mod adds on top of sending: stop, the command list, config re-read, dropped prompts", () => {
	const lastBody = (h: Host) => h.posts.at(-1)?.body;
	const USAGE = { name: "usage", description: "Show usage", source: "builtin" };

	it("stops the running main turn through turn.abort, and only that one", async () => {
		const h = makeHost();
		await h.start();
		await h.fire("turn.start", { turnId: "t-sub", agentId: "a1", text: "" });
		await h.fire("turn.start", { turnId: "t-main", text: "x" });
		h.inbox.push([{ id: "s1", kind: "stop" }]);
		await h.tick();
		await h.tick();
		expect(h.aborted).toEqual([{ turnId: "t-main" }]);
		expect(lastAcks(h)).toContainEqual({ id: "s1", outcome: "stopped" });
	});
	it("a subagent turn that completes does not clear the main turn", async () => {
		const h = makeHost();
		await h.start();
		await h.fire("turn.start", { turnId: "t-main", text: "x" });
		await h.fire("turn.start", { turnId: "t-sub", agentId: "a1", text: "" });
		await h.fire("turn.complete", { turnId: "t-sub", agentId: "a1" });
		await h.tick();
		expect(lastBody(h)?.turn).toBe(true);
	});
	it("a stop with no running turn is refused as not busy, and a paused bridge holds it", async () => {
		const h = makeHost();
		await h.start();
		h.inbox.push([{ id: "s1", kind: "stop" }]);
		await h.tick();
		await h.tick();
		expect(lastAcks(h)).toEqual([{ id: "s1", outcome: "refused:not-busy" }]);
		expect(h.aborted).toEqual([]);
		await h.fire("turn.start", { turnId: "t-main", text: "x" });
		await h.runCommand("neo-pause");
		h.inbox.push([{ id: "s2", kind: "stop" }]);
		await h.tick();
		await h.tick();
		expect(lastAcks(h)).toEqual([{ id: "s2", outcome: "held:paused" }]);
		expect(h.aborted).toEqual([]);
	});
	it("a stop the engine rejects becomes an error acknowledgement", async () => {
		const h = makeHost();
		h.abort.impl = async () => {
			throw new Error("turnId is not the running turn's");
		};
		await h.start();
		await h.fire("turn.start", { turnId: "t-main", text: "x" });
		h.inbox.push([{ id: "s1", kind: "stop" }]);
		await h.tick();
		await h.tick();
		expect(lastAcks(h)[0]?.outcome).toMatch(/^error:turnId is not/);
	});
	it("a stop is not held by the rate limit", async () => {
		const h = makeHost();
		await h.start();
		await h.fire("turn.start", { turnId: "t-main", text: "x" });
		for (let n = 0; n < 5; n++)
			h.inbox.push(
				Array.from({ length: 5 }, (_, i) => ({
					id: `m${n}${i}`,
					kind: "prompt",
					text: "x",
				})),
			);
		for (let n = 0; n < 5; n++) {
			h.advance(-1500);
			await h.tick();
		}
		expect(h.submitted).toHaveLength(20);
		h.inbox.push([{ id: "s1", kind: "stop" }]);
		h.advance(-1500);
		await h.tick();
		h.advance(-1500);
		await h.tick();
		expect(lastAcks(h)).toContainEqual({ id: "s1", outcome: "stopped" });
	});
	it("reports the command list on the first poll and again only when it changed", async () => {
		const h = makeHost();
		h.commandList.value = [
			USAGE,
			{ name: "BAD NAME", description: "x", source: "plugin" },
		];
		await h.start();
		await h.tick();
		expect(lastBody(h)?.commands).toEqual([USAGE]);
		await h.tick();
		expect(lastBody(h)?.commands).toBeUndefined();
		h.advance(COMMANDS_CHECK_MS);
		h.commandList.value = [
			USAGE,
			{ name: "forecast", description: "F", source: "plugin", plugin: "fc" },
		];
		await h.tick();
		expect(lastBody(h)?.commands).toHaveLength(2);
	});
	it("sends the command list again after neo was unreachable (it may have restarted)", async () => {
		const h = makeHost();
		h.commandList.value = [USAGE];
		await h.start();
		await h.tick();
		h.failFetch.value = true;
		await h.tick();
		h.failFetch.value = false;
		await h.tick();
		expect(lastBody(h)?.commands).toEqual([USAGE]);
	});
	it("caps the command list and cleans descriptions", async () => {
		const h = makeHost();
		h.commandList.value = [
			{
				name: "a",
				description: `a\u001b[31mb${"x".repeat(300)}`,
				source: "plugin",
			},
			...Array.from({ length: 399 }, (_, i) => ({
				name: `c${i}`,
				description: "d",
				source: "plugin",
			})),
		];
		await h.start();
		await h.tick();
		const commands = lastBody(h)?.commands ?? [];
		expect(commands).toHaveLength(MAX_COMMANDS);
		expect(commands[0]?.description).toBe(`ab${"x".repeat(198)}`);
	});
	it("says its version and whether a main turn runs in every poll", async () => {
		const h = makeHost();
		await h.start();
		await h.tick();
		expect(lastBody(h)).toMatchObject({ mod: MOD_VERSION, turn: false });
		await h.fire("turn.start", { turnId: "t-main", text: "x" });
		await h.tick();
		expect(lastBody(h)?.turn).toBe(true);
		await h.fire("turn.complete", { turnId: "t-main" });
		await h.tick();
		expect(lastBody(h)?.turn).toBe(false);
	});
	it("a prompt the engine drops is refused, not reported as submitted", async () => {
		const h = makeHost();
		h.submit.impl = async () => ({ drop: "a Stop stands" });
		await h.start();
		h.inbox.push([{ id: "m1", kind: "prompt", text: "x" }]);
		await h.tick();
		await h.tick();
		expect(lastAcks(h)).toEqual([{ id: "m1", outcome: "refused:dropped" }]);
	});
	it("expands a ~ socket path with HOME", async () => {
		const h = makeHost({
			...CONFIG,
			socket: "~/.local/state/neo/claude/bridge.sock",
		});
		await h.start();
		await h.tick();
		expect(h.posts[0]?.socketPath).toBe(
			"/home/x/.local/state/neo/claude/bridge.sock",
		);
		const none = makeHost({
			...CONFIG,
			socket: "~/.local/state/neo/claude/bridge.sock",
		});
		none.home.value = undefined;
		await none.start();
		expect(none.pending()).toHaveLength(0);
	});
	it("reads the config again every minute and right after a 401", async () => {
		const h = makeHost();
		await h.start();
		expect(h.reads.count).toBe(1);
		h.fetchStatus.value = 401;
		await h.tick();
		expect(h.reads.count).toBe(2);
		h.fetchStatus.value = 200;
		h.advance(CONFIG_REREAD_MS);
		await h.tick();
		expect(h.reads.count).toBe(3);
	});
	it("turn hooks always pass the event on unchanged", async () => {
		const h = makeHost();
		await h.start();
		for (const event of ["turn.start", "turn.complete"]) {
			const e = { turnId: "t", text: "x" };
			expect(await h.fire(event, e)).toBe(e);
		}
	});
	it("exports the lists neo mirrors", () => {
		expect(DEFAULT_COMMANDS).toEqual([
			"usage",
			"cost",
			"context",
			"model",
			"compact",
			"clear",
		]);
		expect(NEVER_COMMANDS).toContain("reload-plugins");
		expect(PANEL_COMMANDS).toEqual(["usage", "cost"]);
	});
});
