import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Follower, type FollowerIo } from "./follower.js";
import type { ThreadItem } from "./model.js";
import type { HookLiveState, SpoolEvent } from "./plugin/spool.js";
import type { Resolved } from "./probe.js";
import { dropPartialFirstLine } from "./tail.js";
import {
	type HistoryPage,
	MESSAGE_BYTES,
	type Patch,
	type SenderStatus,
	type SnapshotMessage,
	type ViewMessage,
} from "./wire.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const pathOf = (id: string) => `.claude/projects/-work-demo/${id}.jsonl`;
const fixture = (name: string) => readFileSync(join(dir, name));

const resolved = (
	id: string,
	status: "busy" | "idle" | "waiting" | "unknown" = "idle",
	extra: Record<string, unknown> = {},
	paneId: string | null = null,
): Resolved => ({
	ok: true,
	ambiguous: false,
	paneId,
	serverPid: null,
	others: [],
	transcript: pathOf(id),
	session: {
		pid: 100,
		sessionId: id,
		cwd: "/work/demo",
		startedAt: 1,
		status,
		...extra,
	},
});
const okA = (status: "busy" | "idle" | "waiting" = "idle", extra = {}) =>
	resolved(A, status, extra);

/** The clock of the follower tests: a fixed moment, in ms and in the seconds the hook states use. */
const NOW_MS = 1_800_000_000_000;
const NOW_S = NOW_MS / 1000;

interface Fake {
	io: FollowerIo;
	hooks: Map<string, HookLiveState>;
	files: Map<string, Buffer>;
	inos: Map<string, string>;
	reads: number;
	probes: number;
	append(path: string, text: string | Buffer): void;
}

/** Reads slice a Buffer the way the real script does; a probe answer is used once, the last one stays. */
function fakeIo(
	files: Map<string, Buffer>,
	answers: Array<Resolved | Error>,
): Fake {
	const queue = [...answers];
	const fake: Fake = {
		files,
		hooks: new Map(),
		inos: new Map(),
		reads: 0,
		probes: 0,
		append(path, text) {
			files.set(
				path,
				Buffer.concat([
					files.get(path) ?? Buffer.alloc(0),
					Buffer.from(text as string),
				]),
			);
		},
		io: {
			hook: (id) => fake.hooks.get(id),
			now: () => NOW_MS,
			async probe() {
				fake.probes += 1;
				const next = queue.length > 1 ? queue.shift() : queue[0];
				if (next instanceof Error) throw next;
				return next as Resolved;
			},
			async read({ path, from, maxBytes, fromEnd }) {
				fake.reads += 1;
				const file = files.get(path);
				if (!file) return null;
				const start = fromEnd ? Math.max(0, file.length - maxBytes) : from;
				return {
					ino: fake.inos.get(path) ?? "1",
					size: file.length,
					start,
					bytes: Buffer.from(file.subarray(start, start + maxBytes)),
				};
			},
		},
	};
	return fake;
}

const withFile = (name: string, id = A) =>
	new Map<string, Buffer>([[pathOf(id), fixture(name)]]);

const collect = (f: Follower) => {
	const got: ViewMessage[] = [];
	f.onMessage((m) => got.push(m));
	return got;
};

const userLine = (id: string, text: string) =>
	`${JSON.stringify({ type: "user", uuid: id, timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: text }, promptSource: "typed", origin: { kind: "human" }, version: "2.1.349" })}\n`;
const assistantLine = (id: string, text: string) =>
	`${JSON.stringify({ type: "assistant", uuid: id, timestamp: "2026-01-02T00:00:01.000Z", message: { id: `msg-${id}`, role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }, version: "2.1.349" })}\n`;

const appended = (messages: ViewMessage[]): ThreadItem[] =>
	messages.flatMap((m) =>
		m.type === "patches"
			? m.patches.flatMap((p) => (p.op === "append" ? [p.item] : []))
			: [],
	);
const textOf = (item: ThreadItem) => (item as { text: string }).text;

describe("Follower", () => {
	it("opens with a snapshot of the main lane and the registry status", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower(fake.io);
		await f.start();
		const s = f.snapshot();
		expect(s).toMatchObject({
			type: "snapshot",
			sessionId: A,
			status: { state: "busy", newerThanTested: false, ambiguous: false },
			olderCursor: null,
		});
		expect(s.items.every((i) => i.lane === "main")).toBe(true);
		expect(s.items.map((i) => i.kind)).toContain("assistant-thinking");
		expect(s.summary.title).toBe("demo session");
		expect(f.sessionId).toBe(A);
	});

	it("streams appended lines as patches, in file order", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower(fake.io);
		await f.start();
		const got = collect(f);
		fake.append(
			pathOf(A),
			userLine("n-1", "first") +
				assistantLine("n-2", "second") +
				userLine("n-3", "third"),
		);
		await f.pollOnce();
		const patches = got.filter((m) => m.type === "patches");
		expect(patches).toHaveLength(1);
		expect(patches[0]).toMatchObject({ sessionId: A });
		expect(appended(got).map((i) => i.id)).toEqual(["n-1", "n-2#0", "n-3"]);
		await f.pollOnce();
		expect(got.filter((m) => m.type === "patches")).toHaveLength(1);
	});

	it("keeps a multi-byte character and a long line intact across polls", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower(fake.io);
		await f.start();
		const got = collect(f);
		const line = Buffer.from(
			assistantLine(
				"long-1",
				`Gr\u00fc\u00dfe \u{1F680} ${"x".repeat(700_000)}`,
			),
		);
		// the first poll sees 300 KB and half of the u-umlaut's two bytes, the second the rest
		const cut = line.indexOf(0xc3) + 1;
		fake.append(pathOf(A), line.subarray(0, cut));
		await f.pollOnce();
		expect(appended(got)).toEqual([]);
		fake.append(pathOf(A), line.subarray(cut));
		fake.append(pathOf(A), userLine("after", "after the long line"));
		await f.pollOnce();
		const items = appended(got);
		expect(items.map((i) => i.id)).toEqual(["long-1#0", "after"]);
		expect(textOf(items[0] as ThreadItem)).toContain(
			"Gr\u00fc\u00dfe \u{1F680}",
		);
		expect(items.filter((i) => i.id === "long-1#0")).toHaveLength(1);
	});

	it("follows a transcript that appears after the view opened", async () => {
		const files = new Map<string, Buffer>();
		const fake = fakeIo(files, [okA("idle")]);
		const f = new Follower(fake.io);
		await f.start();
		expect(f.snapshot()).toMatchObject({ sessionId: A, items: [] });
		const got = collect(f);
		await f.pollOnce();
		expect(got.filter((m) => m.type === "patches")).toEqual([]);
		files.set(pathOf(A), Buffer.from(userLine("n-1", "hello")));
		await f.pollOnce();
		expect(appended(got).map((i) => i.id)).toEqual(["n-1"]);
		expect(got.some((m) => m.type === "snapshot")).toBe(false);
	});

	it("starts over when the file was replaced or shrank", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("idle")]);
		const f = new Follower(fake.io);
		await f.start();
		const got = collect(f);
		fake.files.set(pathOf(A), Buffer.from(userLine("only", "rewritten")));
		await f.pollOnce();
		expect(got.filter((m) => m.type === "patches")).toEqual([]);
		const snapshot = got.find((m) => m.type === "snapshot") as SnapshotMessage;
		expect(snapshot.items.map((i) => i.id)).toEqual(["only"]);
		// the same size but another file
		const got2 = collect(f);
		fake.inos.set(pathOf(A), "2");
		fake.files.set(pathOf(A), Buffer.from(userLine("other", "replaced")));
		await f.pollOnce();
		expect(got2.filter((m) => m.type === "snapshot")).toHaveLength(1);
	});

	it("switches to the new session after /clear and sends a fresh snapshot", async () => {
		const files = withFile("session-basic.jsonl");
		files.set(pathOf(B), fixture("session-clear-b.jsonl"));
		const fake = fakeIo(files, [okA("idle"), resolved(B, "idle")]);
		const f = new Follower(fake.io);
		await f.start();
		const got = collect(f);
		await f.probeOnce();
		expect(got.filter((m) => m.type === "snapshot").at(-1)).toMatchObject({
			sessionId: B,
		});
		expect(f.sessionId).toBe(B);
		expect(
			f
				.snapshot()
				.items.some(
					(i) => i.kind === "user-message" && i.text.includes("after clear"),
				),
		).toBe(true);
		expect(f.snapshot().items.some((i) => i.id === "u-0001")).toBe(false);
	});

	it("asks the io for the sender of the session, tells it which session was left, and refreshStatus sends a changed sender", async () => {
		const files = withFile("session-basic.jsonl");
		files.set(pathOf(B), fixture("session-clear-b.jsonl"));
		const fake = fakeIo(files, [okA("idle"), resolved(B, "idle")]);
		const left: string[] = [];
		let sender: SenderStatus = { kind: "none" };
		const f = new Follower({
			...fake.io,
			sender: (id) => (id === A ? sender : { kind: "none" }),
			left: (id) => left.push(id),
		});
		await f.start();
		expect(f.status.sender).toEqual({ kind: "none" });
		const got = collect(f);
		sender = { kind: "mod", paused: false };
		f.refreshStatus();
		f.refreshStatus();
		expect(got.filter((m) => m.type === "status")).toHaveLength(1);
		expect(f.snapshot().status.sender).toEqual({ kind: "mod", paused: false });
		expect(left).toEqual([]);
		await f.probeOnce();
		expect(left).toEqual([A]);
		expect(f.status.sender).toEqual({ kind: "none" });
	});

	it("shows /compact appended live as a compact row and a notice, never as a user message", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower(fake.io);
		await f.start();
		const got = collect(f);
		fake.append(
			pathOf(A),
			`${JSON.stringify({ type: "system", subtype: "compact_boundary", content: "Conversation compacted", uuid: "cb-1", timestamp: "2026-01-02T00:00:00.000Z", compactMetadata: { trigger: "manual", preTokens: 1000, postTokens: 100 } })}\n${JSON.stringify({ type: "user", uuid: "cs-1", isCompactSummary: true, timestamp: "2026-01-02T00:00:01.000Z", message: { role: "user", content: "This session is being continued. Summary: ..." } })}\n`,
		);
		await f.pollOnce();
		const items = appended(got);
		expect(items.map((i) => i.kind)).toEqual(["compact", "notice"]);
		expect(items.some((i) => i.kind === "user-message")).toBe(false);
	});

	it("an ssh failure keeps the thread and reports unreachable", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [
			okA("busy"),
			new Error("ssh: no route"),
			okA("busy"),
		]);
		const f = new Follower(fake.io);
		await f.start();
		const before = f.snapshot().items;
		const got = collect(f);
		await f.probeOnce();
		expect(got).toEqual([
			{
				type: "status",
				status: expect.objectContaining({ state: "unreachable" }),
			},
		]);
		expect(f.failing).toBe(true);
		expect(f.snapshot().items).toEqual(before);
		await f.probeOnce();
		expect(f.failing).toBe(false);
		expect(f.status.state).toBe("busy");
		expect(got.at(-1)).toMatchObject({
			type: "status",
			status: { state: "busy" },
		});
	});

	it("a failing read reports unreachable and recovers by itself", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower(fake.io);
		await f.start();
		const got = collect(f);
		const read = fake.io.read;
		fake.io.read = async () => {
			throw new Error("ssh: reset");
		};
		await f.pollOnce();
		expect(f.pollFailing).toBe(true);
		expect(f.status.state).toBe("unreachable");
		fake.io.read = read;
		fake.append(pathOf(A), userLine("late", "late line"));
		await f.pollOnce();
		expect(f.failing).toBe(false);
		expect(appended(got).map((i) => i.id)).toEqual(["late"]);
		expect(f.status.state).toBe("busy");
	});

	it("says none when Claude left the pane and keeps the thread", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [
			okA("idle"),
			{ ok: false, reason: "no-claude-in-pane" },
		]);
		const f = new Follower(fake.io);
		await f.start();
		const before = f.snapshot().items;
		const got = collect(f);
		await f.probeOnce();
		expect(got).toEqual([
			{ type: "status", status: expect.objectContaining({ state: "none" }) },
		]);
		expect(f.snapshot().items).toEqual(before);
		const reads = fake.reads;
		fake.append(pathOf(A), userLine("x", "ignored"));
		await f.pollOnce();
		expect(fake.reads).toBe(reads);
	});

	it("reports a version newer than tested", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [
			okA("busy", { version: "2.2.0" }),
		]);
		const f = new Follower(fake.io);
		await f.start();
		expect(f.snapshot().status).toMatchObject({
			version: "2.2.0",
			newerThanTested: true,
		});
	});

	it("takes the version of the newest record when the registry has none", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower(fake.io);
		await f.start();
		expect(f.snapshot().status.version).toBe("2.1.349");
	});

	it("shows the registry's waiting reason", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [
			okA("waiting", { waitingFor: "permission prompt" }),
		]);
		const f = new Follower(fake.io);
		await f.start();
		expect(f.snapshot().status).toMatchObject({
			state: "waiting",
			waitingFor: "permission prompt",
		});
	});

	it("never sends a message over MESSAGE_BYTES", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower(fake.io);
		await f.start();
		const got = collect(f);
		let lines = "";
		for (let i = 0; i < 400; i++)
			lines += assistantLine(`big-${i}`, "y".repeat(19_000));
		fake.append(pathOf(A), lines);
		await f.pollOnce();
		const messages = got.filter((m) => m.type === "patches");
		expect(messages.length).toBeGreaterThan(1);
		for (const m of got)
			expect(Buffer.byteLength(JSON.stringify(m))).toBeLessThanOrEqual(
				MESSAGE_BYTES,
			);
		expect(appended(got)).toHaveLength(400);
		expect(Buffer.byteLength(JSON.stringify(f.snapshot()))).toBeLessThanOrEqual(
			MESSAGE_BYTES,
		);
	});

	it("measures a message in UTF-8 bytes, not characters (CJK text)", async () => {
		const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
		const cjk = "\u6f22".repeat(3_000);
		const files = withFile("session-basic.jsonl");
		const fake = fakeIo(files, [okA("busy")]);
		let lines = "";
		for (let i = 0; i < 300; i++) lines += assistantLine(`cjk-${i}`, cjk);
		fake.append(pathOf(A), lines);
		const f = new Follower(fake.io);
		await f.start();
		expect(bytes(f.snapshot())).toBeLessThanOrEqual(MESSAGE_BYTES);
		const got = collect(f);
		fake.append(pathOf(A), assistantLine("cjk-live-0", cjk).repeat(1));
		let more = "";
		for (let i = 1; i < 300; i++) more += assistantLine(`cjk-live-${i}`, cjk);
		fake.append(pathOf(A), more);
		await f.pollOnce();
		expect(got.length).toBeGreaterThan(1);
		for (const m of got) expect(bytes(m)).toBeLessThanOrEqual(MESSAGE_BYTES);
		const snapshot = f.snapshot();
		expect(bytes(snapshot)).toBeLessThanOrEqual(MESSAGE_BYTES);
		const page = await f.history(A, snapshot.olderCursor as string);
		expect(bytes(page)).toBeLessThanOrEqual(MESSAGE_BYTES);
	});

	it("pages back through one transcript line whose items do not fit on a page, losing none", async () => {
		const blocks = Array.from({ length: 40 }, (_, i) => ({
			type: "text",
			text: `block-${i}-${"x".repeat(19_000)}`,
		}));
		const big = `${JSON.stringify({ type: "assistant", uuid: "big", timestamp: "2026-01-02T00:00:01.000Z", message: { id: "msg-big", role: "assistant", content: blocks, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }, version: "2.1.349" })}\n`;
		let text = userLine("u-first-0", "first") + userLine("u-first-1", "second");
		text += big;
		for (let i = 0; i < 51; i++) text += userLine(`u-last-${i}`, `last ${i}`);
		const fake = fakeIo(new Map([[pathOf(A), Buffer.from(text)]]), [okA()]);
		const f = new Follower(fake.io, { initialWindowBytes: 6_000 });
		await f.start();
		const snapshot = f.snapshot();
		const seen: ThreadItem[] = [...snapshot.items];
		let cursor = snapshot.olderCursor;
		for (let guard = 0; cursor !== null && guard < 100; guard++) {
			const page = await f.history(A, cursor);
			expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
				MESSAGE_BYTES,
			);
			seen.unshift(...page.items);
			cursor = page.cursor;
		}
		expect(cursor).toBeNull();
		const ids = new Set(seen.map((item) => item.id));
		expect(ids.size).toBe(seen.length);
		const blocksSeen = seen.filter(
			(item) =>
				item.kind === "assistant-text" && textOf(item).startsWith("block-"),
		);
		expect(blocksSeen).toHaveLength(40);
		expect(
			seen.filter((item) => item.kind === "user-message").map(textOf),
		).toEqual([
			"first",
			"second",
			...Array.from({ length: 51 }, (_, i) => `last ${i}`),
		]);
	});

	it("keeps the summary within a budget: a flood of queued prompts cannot break a snapshot", async () => {
		const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
		const queue = (n: number, text: string) =>
			`${JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: `2026-01-02T00:00:${String(n).padStart(2, "0")}.000Z`, sessionId: A, content: text })}\n`;
		let lines = "";
		for (let i = 0; i < 40; i++)
			lines += queue(i, `q${i} ${"y".repeat(19_000)}`);
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		fake.append(pathOf(A), lines);
		const f = new Follower(fake.io);
		await f.start();
		const snapshot = f.snapshot();
		expect(bytes(snapshot)).toBeLessThanOrEqual(MESSAGE_BYTES);
		expect(snapshot.summary.queued.length).toBeLessThanOrEqual(20);
		expect(snapshot.items.length).toBeGreaterThan(0);
	});

	it("sends a fresh snapshot instead of dropping a patch that cannot fit", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower(fake.io, { messageBytes: 6_000 });
		await f.start();
		const got = collect(f);
		let lines = "";
		for (let i = 0; i < 10; i++)
			lines += `${JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: `2026-01-02T00:00:0${i}.000Z`, sessionId: A, content: `q${i} ${"y".repeat(900)}` })}\n`;
		fake.append(pathOf(A), lines);
		await f.pollOnce();
		const snapshots = got.filter((m) => m.type === "snapshot");
		expect(snapshots.length).toBe(1);
		expect((snapshots[0] as SnapshotMessage).summary.queued).toHaveLength(10);
	});

	it("shrinks a single patch that alone is too big instead of sending it", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower(fake.io, { messageBytes: 8_000 });
		await f.start();
		const got = collect(f);
		const hunks = [
			{
				oldStart: 1,
				oldLines: 400,
				newStart: 1,
				newLines: 400,
				lines: Array.from({ length: 400 }, () => `+${"z".repeat(400)}`),
			},
		];
		fake.append(
			pathOf(A),
			`${JSON.stringify({ type: "assistant", uuid: "tc", message: { id: "m", content: [{ type: "tool_use", id: "toolu_big", name: "Edit", input: { file_path: "/f" } }] } })}\n${JSON.stringify({ type: "user", uuid: "tr", message: { content: [{ type: "tool_result", tool_use_id: "toolu_big", content: "ok" }] }, toolUseResult: { filePath: "/f", structuredPatch: hunks } })}\n`,
		);
		await f.pollOnce();
		for (const m of got)
			expect(JSON.stringify(m).length).toBeLessThanOrEqual(8_000);
		const patch = got
			.flatMap((m) => (m.type === "patches" ? m.patches : []))
			.find((p: Patch) => p.op === "patch" && p.id === "toolu_big");
		expect(patch).toMatchObject({ changes: { status: "done" } });
	});

	it("counts the lines it could not read", async () => {
		const files = withFile("session-basic.jsonl");
		files.set(
			pathOf(A),
			Buffer.concat([
				Buffer.from("{broken\n"),
				Buffer.from('{"type":"future-thing"}\n'),
				files.get(pathOf(A)) as Buffer,
			]),
		);
		const f = new Follower(fakeIo(files, [okA()]).io);
		await f.start();
		expect(f.snapshot().skipped).toBeGreaterThanOrEqual(3);
	});

	it("shows a 3 MB Write line as a call that is too large, without counting it as skipped", async () => {
		const files = withFile("session-basic.jsonl");
		const fake = fakeIo(files, [okA()]);
		const follower = new Follower(fake.io);
		await follower.start();
		const unread = follower.snapshot().skipped;
		const got = collect(follower);
		const big = `{"type":"assistant","uuid":"w-1","timestamp":"2026-01-02T00:00:00.000Z","message":{"id":"m-w","role":"assistant","content":[{"type":"tool_use","id":"toolu_W1","name":"Write","input":{"file_path":"/w/f","content":"${"x".repeat(3_000_000)}"}}]}}\n`;
		fake.append(pathOf(A), big);
		await follower.pollOnce();
		const patches = got.flatMap((m) => (m.type === "patches" ? m.patches : []));
		expect(patches).toContainEqual(
			expect.objectContaining({
				op: "append",
				item: expect.objectContaining({
					id: "toolu_W1",
					name: "Write",
					input: null,
					oversize: { bytes: expect.any(Number) },
				}),
			}),
		);
		expect(follower.snapshot().skipped).toBe(unread);
		expect(got.some((m) => m.type === "status" && "skipped" in m)).toBe(false);
	});

	it("sends the skipped count with a status message when it changes", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA()]);
		const f = new Follower(fake.io);
		await f.start();
		const got = collect(f);
		fake.append(pathOf(A), "{not json\n");
		await f.pollOnce();
		const skipped = got.filter((m) => m.type === "status");
		expect(skipped).toHaveLength(1);
		expect(skipped[0]).toMatchObject({ skipped: expect.any(Number) });
		const before = got.length;
		fake.append(pathOf(A), userLine("n-9", "fine"));
		await f.pollOnce();
		expect(
			got.slice(before).some((m) => m.type === "status" && "skipped" in m),
		).toBe(false);
	});

	it("pages history from memory and then from the file without loss or doubles", async () => {
		const total = 200;
		let content = "";
		for (let i = 0; i < total; i++) content += userLine(`h-${i}`, `m${i}`);
		const fake = fakeIo(new Map([[pathOf(A), Buffer.from(content)]]), [okA()]);
		const f = new Follower(fake.io, {
			initialWindowBytes: 4096,
			snapshotItems: 5,
			historyWindowBytes: 2048,
			pageItems: 7,
			model: { maxItems: 20, maxChars: 8_000_000 },
		});
		await f.start();
		const snapshot = f.snapshot();
		expect(snapshot.olderCursor).toMatch(/^m:/);
		let items: ThreadItem[] = [...snapshot.items];
		let cursor = snapshot.olderCursor;
		const cursors: string[] = [];
		for (let guard = 0; cursor && guard < 500; guard++) {
			cursors.push(cursor);
			const page: HistoryPage = await f.history(A, cursor);
			const have = new Set(items.map((i) => i.id));
			items = [...page.items.filter((i) => !have.has(i.id)), ...items];
			cursor = page.cursor;
		}
		expect(cursor).toBeNull();
		expect(cursors.some((c) => c.startsWith("m:"))).toBe(true);
		expect(cursors.some((c) => c.startsWith("f:"))).toBe(true);
		expect(items.map(textOf)).toEqual(
			Array.from({ length: total }, (_, i) => `m${i}`),
		);
	});

	it("never cuts inside a line: all the items of a record come on one page", async () => {
		// one assistant record per block would be 1 item per line; use user lines with two tool results (two items per line)
		let content = "";
		for (let i = 0; i < 60; i++)
			content += `${JSON.stringify({
				type: "user",
				uuid: `r-${i}`,
				message: {
					content: [
						{ type: "tool_result", tool_use_id: `t-${i}-a`, content: "a" },
						{ type: "tool_result", tool_use_id: `t-${i}-b`, content: "b" },
					],
				},
			})}\n`;
		const fake = fakeIo(new Map([[pathOf(A), Buffer.from(content)]]), [okA()]);
		const f = new Follower(fake.io, {
			initialWindowBytes: 2048,
			snapshotItems: 3,
			historyWindowBytes: 1500,
			pageItems: 5,
			model: { maxItems: 4, maxChars: 8_000_000 },
		});
		await f.start();
		const snapshot = f.snapshot();
		let items: ThreadItem[] = [...snapshot.items];
		let cursor = snapshot.olderCursor;
		for (let guard = 0; cursor && guard < 500; guard++) {
			const page: HistoryPage = await f.history(A, cursor);
			const have = new Set(items.map((i) => i.id));
			items = [...page.items.filter((i) => !have.has(i.id)), ...items];
			cursor = page.cursor;
		}
		expect(items.map((i) => i.id).sort()).toEqual(
			Array.from({ length: 60 }, (_, i) => [`t-${i}-a`, `t-${i}-b`])
				.flat()
				.sort(),
		);
	});

	it("refuses a history call for another session and a bad cursor", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA()]);
		const f = new Follower(fake.io);
		await f.start();
		await expect(f.history(B, "f:0")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		for (const bad of ["x:1", "f:-1", "f:abc", "m:", "f:", ""])
			await expect(f.history(A, bad)).rejects.toMatchObject({
				code: "INVALID",
			});
	});

	it("answers a history call of a changed file with a conflict", async () => {
		let content = "";
		for (let i = 0; i < 100; i++) content += userLine(`h-${i}`, `m${i}`);
		const fake = fakeIo(new Map([[pathOf(A), Buffer.from(content)]]), [okA()]);
		const f = new Follower(fake.io, {
			initialWindowBytes: 2048,
			model: { maxItems: 20, maxChars: 8_000_000 },
		});
		await f.start();
		fake.inos.set(pathOf(A), "99");
		const cursor = f.snapshot().olderCursor as string;
		await expect(
			f.history(A, cursor.startsWith("f:") ? cursor : "f:2000"),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("drops a cut first line of the window and of a history page", () => {
		const out = dropPartialFirstLine(Buffer.from("cut\nnext\n"));
		expect(out.rest.toString()).toBe("next\n");
		expect(out.dropped).toBe(4);
		const none = dropPartialFirstLine(Buffer.from("no newline"));
		expect(none.rest.length).toBe(0);
		expect(none.dropped).toBe(10);
	});

	it("tells listeners apart from a throwing one", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA()]);
		const f = new Follower(fake.io);
		await f.start();
		f.onMessage(() => {
			throw new Error("boom");
		});
		const got = collect(f);
		fake.append(pathOf(A), userLine("n-1", "x"));
		await f.pollOnce();
		expect(appended(got)).toHaveLength(1);
	});
});

// ---- hook events ----------------------------------------------------------------------------------------------------

const hookState = (
	session: string,
	over: Partial<HookLiveState> = {},
): HookLiveState => ({
	session,
	status: "idle",
	pausedForBackground: false,
	agents: [],
	lastEvent: "Stop",
	updatedAt: NOW_S,
	...over,
});
const sessionStart = (
	session: string,
	over: Partial<SpoolEvent> = {},
): SpoolEvent => ({
	event: "SessionStart",
	at: NOW_S,
	session,
	pane: "%3",
	tmux: "/tmp/tmux-1000/neo,1,0",
	source: "clear",
	...over,
});
const statuses = (got: ViewMessage[]) =>
	got.flatMap((m) => (m.type === "status" ? [m.status] : []));
const bothFiles = () =>
	new Map<string, Buffer>([
		[pathOf(A), fixture("session-basic.jsonl")],
		[pathOf(B), fixture("session-basic.jsonl")],
	]);

describe("Follower with hook events", () => {
	it("without hook events the status is the registry's, as before the plugin", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower({ probe: fake.io.probe, read: fake.io.read });
		await f.start();
		expect(f.status).toEqual({
			state: "busy",
			version: expect.any(String),
			newerThanTested: false,
			ambiguous: false,
			sender: { kind: "none" },
		});
		expect(f.status).not.toHaveProperty("pausedForBackground");
		expect(f.status).not.toHaveProperty("failed");
		// a hook-less io next to a hub that knows nothing of the session
		const quiet = fakeIo(withFile("session-basic.jsonl"), [okA("idle")]);
		const g = new Follower(quiet.io);
		await g.start();
		expect(g.status.state).toBe("idle");
		expect(g.status).not.toHaveProperty("failed");
	});

	it("shows waiting from a hook event before the registry says so", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower(fake.io);
		await f.start();
		const got = collect(f);
		fake.hooks.set(
			A,
			hookState(A, {
				status: "waiting",
				waitingFor: "permission prompt",
				lastEvent: "PermissionRequest",
			}),
		);
		await f.hookEvent({ event: "PermissionRequest", at: NOW_S, session: A });
		expect(statuses(got).at(-1)).toMatchObject({
			state: "waiting",
			waitingFor: "permission prompt",
		});
		// the answer comes by hook too: back to busy
		fake.hooks.set(
			A,
			hookState(A, { status: "busy", lastEvent: "PostToolUse" }),
		);
		await f.hookEvent({ event: "PostToolUse", at: NOW_S, session: A });
		expect(statuses(got).at(-1)).toMatchObject({ state: "busy" });
		expect(statuses(got).at(-1)).not.toHaveProperty("waitingFor");
	});

	it("ignores a hook state older than an hour", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower(fake.io);
		await f.start();
		fake.hooks.set(
			A,
			hookState(A, {
				status: "waiting",
				waitingFor: "permission prompt",
				updatedAt: NOW_S - 3_700,
			}),
		);
		await f.hookEvent({
			event: "PermissionRequest",
			at: NOW_S - 3_700,
			session: A,
		});
		expect(f.status.state).toBe("busy");
	});

	it("shows the registry's idle when its last update is newer than a stale hook waiting", async () => {
		// the registry entry updated 10 s ago and says idle; a PermissionRequest from 10 minutes ago never got its follow-up
		const fake = fakeIo(withFile("session-basic.jsonl"), [
			okA("idle", { updatedAt: NOW_MS - 10_000 }),
		]);
		const f = new Follower(fake.io);
		await f.start();
		fake.hooks.set(
			A,
			hookState(A, {
				status: "waiting",
				waitingFor: "permission prompt",
				lastEvent: "PermissionRequest",
				updatedAt: NOW_S - 600,
			}),
		);
		expect(f.status).toMatchObject({ state: "idle" });
		expect(f.status).not.toHaveProperty("waitingFor");
	});

	it("freshness is the registry's statusUpdatedAt when it has one: a name or a peer change that bumps updatedAt does not silence a newer hook state (Claude Code 2.1.353)", async () => {
		// updatedAt moved 5 s ago for a reason that is not a status change; the status last changed 10 minutes ago
		const fake = fakeIo(withFile("session-basic.jsonl"), [
			okA("busy", {
				updatedAt: NOW_MS - 5_000,
				statusUpdatedAt: NOW_MS - 600_000,
			}),
		]);
		const f = new Follower(fake.io);
		await f.start();
		fake.hooks.set(
			A,
			hookState(A, {
				status: "waiting",
				waitingFor: "permission prompt",
				lastEvent: "PermissionRequest",
				updatedAt: NOW_S - 60,
			}),
		);
		expect(f.status).toMatchObject({
			state: "waiting",
			waitingFor: "permission prompt",
		});
	});

	it("says paused for background work and failed while idle", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("idle")]);
		const f = new Follower(fake.io);
		await f.start();
		fake.hooks.set(A, hookState(A, { pausedForBackground: true }));
		expect(f.status).toMatchObject({
			state: "idle",
			pausedForBackground: true,
		});
		fake.hooks.set(
			A,
			hookState(A, { failed: "rate_limit", lastEvent: "StopFailure" }),
		);
		expect(f.status).toMatchObject({ state: "idle", failed: "rate_limit" });
		expect(f.status).not.toHaveProperty("pausedForBackground");
		// not while busy: a new turn started
		fake.hooks.set(A, hookState(A, { status: "busy", failed: "rate_limit" }));
		expect(f.status.state).toBe("busy");
		expect(f.status).not.toHaveProperty("failed");
	});

	it("a failed probe and no Claude in the pane beat the hook state", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [
			okA("idle"),
			new Error("ssh: down"),
			{ ok: false, reason: "no-claude-in-pane" },
		]);
		const f = new Follower(fake.io);
		await f.start();
		fake.hooks.set(
			A,
			hookState(A, { status: "waiting", waitingFor: "permission prompt" }),
		);
		expect(f.status.state).toBe("waiting");
		await f.probeOnce();
		expect(f.status.state).toBe("unreachable");
		await f.probeOnce();
		expect(f.status.state).toBe("none");
	});

	it("an ended session reads as no Claude in the pane", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("idle")]);
		const f = new Follower(fake.io);
		await f.start();
		fake.hooks.set(
			A,
			hookState(A, { status: "ended", lastEvent: "SessionEnd" }),
		);
		expect(f.status.state).toBe("none");
	});

	it("switches to the new session on SessionStart of its pane, without waiting for a probe", async () => {
		const fake = fakeIo(bothFiles(), [resolved(A, "idle", {}, "%3")]);
		const f = new Follower(fake.io);
		await f.start();
		expect(f.paneId).toBe("%3");
		const got = collect(f);
		await f.hookEvent(sessionStart(B));
		expect(got.filter((m) => m.type === "snapshot").at(-1)).toMatchObject({
			sessionId: B,
		});
		await f.probeOnce(); // the registry still names A
		expect(f.sessionId).toBe(B);
		// and the status of the old session's registry entry is not B's
		expect(f.status.state).not.toBe("waiting");
	});

	it("a flood of SessionStart events with new session ids switches (and reads) once, not once per id", async () => {
		let clock = NOW_MS;
		const fake = fakeIo(bothFiles(), [resolved(A, "idle", {}, "%3")]);
		const f = new Follower({ ...fake.io, now: () => clock });
		await f.start();
		await f.hookEvent(sessionStart(B, { at: NOW_S }));
		expect(f.sessionId).toBe(B);
		const reads = fake.reads;
		for (let n = 0; n < 500; n++) {
			const id = `${n.toString(16).padStart(8, "0")}-3333-4333-8333-333333333333`;
			fake.files.set(pathOf(id), fixture("session-basic.jsonl"));
			await f.hookEvent(sessionStart(id, { at: NOW_S + 1 + n }));
		}
		expect(f.sessionId).toBe(B);
		expect(fake.reads - reads).toBeLessThanOrEqual(1);
		// a real /clear a little later still switches
		clock += 2_000;
		fake.files.set(pathOf(A), fixture("session-basic.jsonl"));
		await f.hookEvent(sessionStart(A, { at: NOW_S + 600 }));
		expect(f.sessionId).toBe(A);
	});

	it("a SessionStart from another tmux server or without a pane does not switch", async () => {
		const fake = fakeIo(bothFiles(), [resolved(A, "idle", {}, "%3")]);
		const f = new Follower(fake.io);
		await f.start();
		const got = collect(f);
		await f.hookEvent(sessionStart(B, { tmux: "/tmp/tmux-1000/default,1,0" }));
		await f.hookEvent(sessionStart(B, { pane: undefined }));
		await f.hookEvent(sessionStart(B, { tmux: undefined }));
		await f.hookEvent(sessionStart(B, { pane: "%4" }));
		await f.hookEvent(sessionStart(B, { tmux: "/tmp/tmux-1000/not-neo,1,0" }));
		expect(f.sessionId).toBe(A);
		expect(got.filter((m) => m.type === "snapshot")).toEqual([]);
	});

	it("a SessionStart with no transcript path that fits is ignored", async () => {
		const fake = fakeIo(bothFiles(), [resolved(A, "idle", {}, "%3")]);
		const f = new Follower(fake.io);
		await f.start();
		await f.hookEvent(sessionStart("not-a-uuid" as string));
		expect(f.sessionId).toBe(A);
	});

	it("SessionEnd by /clear probes at once and keeps the old id from coming back", async () => {
		const fake = fakeIo(bothFiles(), [
			resolved(A, "idle", {}, "%3"),
			resolved(A, "idle", {}, "%3"),
			resolved(B, "idle", {}, "%3"),
		]);
		const f = new Follower(fake.io);
		await f.start();
		const before = fake.probes;
		await f.hookEvent({
			event: "SessionEnd",
			at: NOW_S,
			session: A,
			reason: "clear",
		});
		expect(fake.probes).toBe(before + 1);
		expect(f.sessionId).toBe(A); // that probe still named A
		await f.probeOnce(); // names B now
		expect(f.sessionId).toBe(B);
	});

	it("never switches back to an id an event ended", async () => {
		const fake = fakeIo(bothFiles(), [resolved(A, "idle", {}, "%3")]);
		const f = new Follower(fake.io);
		await f.start();
		await f.hookEvent(sessionStart(B));
		expect(f.sessionId).toBe(B);
		for (let i = 0; i < 3; i++) await f.probeOnce();
		expect(f.sessionId).toBe(B);
	});

	it("an old SessionStart, from before this Claude process started, does not switch", async () => {
		// a backlog the hub drained after the first probe: the pane id is known and the last line is an old SessionStart
		const fake = fakeIo(bothFiles(), [
			resolved(A, "idle", { startedAt: NOW_MS - 600_000 }, "%3"),
		]);
		const f = new Follower(fake.io);
		await f.start();
		const got = collect(f);
		await f.hookEvent(sessionStart(B, { at: NOW_S - 3_600 }));
		expect(f.sessionId).toBe(A);
		expect(got.filter((m) => m.type === "snapshot")).toEqual([]);
		// one from after the process started is a real /clear
		await f.hookEvent(sessionStart(B, { at: NOW_S - 10 }));
		expect(f.sessionId).toBe(B);
	});

	it("a SessionStart older than the last switch does not switch back", async () => {
		const fake = fakeIo(bothFiles(), [
			resolved(A, "idle", { startedAt: NOW_MS - 600_000 }, "%3"),
		]);
		const f = new Follower(fake.io);
		await f.start();
		await f.hookEvent(sessionStart(B, { at: NOW_S - 10 }));
		expect(f.sessionId).toBe(B);
		await f.hookEvent(sessionStart(A, { at: NOW_S - 50 }));
		expect(f.sessionId).toBe(B);
	});

	it("a pane id from another tmux server process does not switch, the server pid of the probe must match", async () => {
		const fake = fakeIo(bothFiles(), [
			Object.assign(resolved(A, "idle", {}, "%3"), {
				serverPid: 4242,
			}) as Resolved,
		]);
		const f = new Follower(fake.io);
		await f.start();
		await f.hookEvent(sessionStart(B, { tmux: "/tmp/tmux-1000/neo,9999,0" }));
		expect(f.sessionId).toBe(A);
		await f.hookEvent(sessionStart(B, { tmux: "/tmp/tmux-1000/neo,4242,0" }));
		expect(f.sessionId).toBe(B);
	});

	it("a probe lets the registry bring back an id a wrong switch ended, once the registry updated after the switch", async () => {
		const fake = fakeIo(bothFiles(), [
			resolved(A, "idle", { updatedAt: NOW_MS - 60_000 }, "%3"),
			// still older than the switch: the id stays ended
			resolved(A, "idle", { updatedAt: NOW_MS - 1_000 }, "%3"),
			// the registry wrote after the switch and still names A: the switch was wrong
			resolved(A, "busy", { updatedAt: NOW_MS + 60_000 }, "%3"),
		]);
		const f = new Follower(fake.io);
		await f.start();
		await f.hookEvent(sessionStart(B));
		expect(f.sessionId).toBe(B);
		await f.probeOnce();
		expect(f.sessionId).toBe(B);
		await f.probeOnce();
		expect(f.sessionId).toBe(A);
	});

	it("the undo of a switch compares the registry with the event's time, both the machine's, not with neo's own clock", async () => {
		const fake = fakeIo(bothFiles(), [
			resolved(A, "idle", { updatedAt: NOW_MS - 60_000 }, "%3"),
			// the machine's clock is an hour ahead of neo's; the registry wrote 1 s before the switch event, A still named
			resolved(A, "idle", { updatedAt: NOW_MS - 1_000 }, "%3"),
		]);
		fake.io.now = () => NOW_MS - 3_600_000;
		const f = new Follower(fake.io);
		await f.start();
		await f.hookEvent(sessionStart(B));
		expect(f.sessionId).toBe(B);
		await f.probeOnce();
		expect(f.sessionId).toBe(B);
	});

	it("a burst of SessionEnd /clear events makes one probe, not one each", async () => {
		const fake = fakeIo(bothFiles(), [resolved(A, "idle", {}, "%3")]);
		const f = new Follower(fake.io);
		await f.start();
		const before = fake.probes;
		await Promise.all(
			Array.from({ length: 30 }, () =>
				f.hookEvent({
					event: "SessionEnd",
					at: NOW_S,
					session: A,
					reason: "clear",
				}),
			),
		);
		expect(fake.probes).toBe(before + 1);
	});

	it("events of a subagent or of another session do not touch the status message", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower(fake.io);
		await f.start();
		const got = collect(f);
		await f.hookEvent({ event: "PreToolUse", at: NOW_S, session: B });
		expect(statuses(got)).toEqual([]);
	});

	it("hands the events of appended lines to its listeners, not those of the first window or of history", async () => {
		const fake = fakeIo(withFile("session-basic.jsonl"), [okA("busy")]);
		const f = new Follower(fake.io);
		const seen: [string, string[]][] = [];
		f.onEvents((sessionId, events) =>
			seen.push([sessionId, events.map((e) => e.kind)]),
		);
		await f.start();
		// the first window held user messages and more: none of it is new
		expect(seen).toEqual([]);
		fake.append(
			pathOf(A),
			userLine("n-1", "first") + assistantLine("n-2", "second"),
		);
		await f.pollOnce();
		expect(seen).toEqual([[A, ["user-message", "assistant-text", "usage"]]]);
		await f.pollOnce();
		expect(seen).toHaveLength(1);
		// a history page reads older bytes and tells nobody
		const cursor = f.snapshot().olderCursor;
		if (cursor) await f.history(A, cursor);
		expect(seen).toHaveLength(1);
	});

	it("hands over the events of a transcript that did not exist when the view opened", async () => {
		const fake = fakeIo(new Map(), [okA("idle")]);
		const f = new Follower(fake.io);
		const seen: string[] = [];
		f.onEvents((_id, events) => seen.push(...events.map((e) => e.kind)));
		await f.start();
		await f.pollOnce();
		expect(seen).toEqual([]);
		fake.append(pathOf(A), userLine("n-1", "first"));
		await f.pollOnce();
		expect(seen).toEqual(["user-message"]);
	});

	it("says when the followed session changes and keeps the live session", async () => {
		const fake = fakeIo(bothFiles(), [okA("idle"), resolved(B, "idle")]);
		const f = new Follower(fake.io);
		const switches: [string | null, string][] = [];
		const order: string[] = [];
		f.onSwitch((from, to) => {
			switches.push([from, to]);
			order.push("switch");
		});
		fake.io.left = () => {
			order.push("left");
		};
		expect(f.live).toBeNull();
		await f.start();
		expect(switches).toEqual([[null, A]]);
		expect(f.live).toMatchObject({ pid: 100, sessionId: A });
		await f.probeOnce();
		expect(switches).toEqual([
			[null, A],
			[A, B],
		]);
		expect(f.live?.sessionId).toBe(B);
		// the listeners hear of it before the sender is told the old session left
		expect(order).toEqual(["switch", "switch", "left"]);
	});

	it("the live session follows a switch by event and is gone when no Claude runs", async () => {
		const fake = fakeIo(bothFiles(), [
			resolved(A, "idle", {}, "%3"),
			{ ok: false, reason: "no-claude-in-pane" },
		]);
		const f = new Follower(fake.io);
		await f.start();
		expect(f.live?.sessionId).toBe(A);
		await f.probeOnce();
		expect(f.live).toBeNull();
	});
});

describe("Follower on-demand reads", () => {
	const asLine = (value: unknown) => `${JSON.stringify(value)}\n`;
	const userText = (id: string, text: string) =>
		asLine({
			type: "user",
			uuid: id,
			timestamp: "2026-01-02T00:00:00.000Z",
			message: { role: "user", content: text },
			promptSource: "typed",
			origin: { kind: "human" },
		});
	const bashCall = (id: string) =>
		asLine({
			type: "assistant",
			uuid: `a-${id}`,
			timestamp: "2026-01-02T00:00:01.000Z",
			message: {
				id: `m-${id}`,
				role: "assistant",
				content: [
					{ type: "tool_use", id, name: "Bash", input: { command: "seq" } },
				],
			},
		});
	const bashResult = (id: string, stdout: string, content = stdout) =>
		asLine({
			type: "user",
			uuid: `r-${id}`,
			timestamp: "2026-01-02T00:00:02.000Z",
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: id, content }],
			},
			toolUseResult: { stdout, stderr: "" },
		});

	/** A transcript from lines; each line's offset is told back. */
	function transcript(lines: string[]) {
		const offsets: number[] = [];
		let at = 0;
		for (const line of lines) {
			offsets.push(at);
			at += Buffer.byteLength(line);
		}
		return { file: Buffer.from(lines.join("")), offsets };
	}

	async function open(lines: string[], paneAnswer = okA()) {
		const t = transcript(lines);
		const files = new Map([[pathOf(A), t.file]]);
		const fake = fakeIo(files, [paneAnswer]);
		const f = new Follower(fake.io);
		await f.start();
		return { f, fake, files, ...t };
	}

	it("tells every item the byte offset of its line, results included", async () => {
		const { f, offsets } = await open([
			userText("u1", "hello"),
			bashCall("toolu_1"),
			bashResult("toolu_1", "out"),
		]);
		const items = f.snapshot().items;
		expect(items.find((i) => i.id === "u1")?.src).toBe(offsets[0]);
		const call = items.find((i) => i.id === "toolu_1");
		expect(call?.src).toBe(offsets[1]);
		expect(call?.kind === "tool-call" && call.result?.src).toBe(offsets[2]);
	});

	it("reads the whole output of a cut Bash result by the line's offset", async () => {
		const big = "y".repeat(30_000);
		const { f, offsets } = await open([
			bashCall("toolu_1"),
			bashResult("toolu_1", big),
		]);
		const call = f.snapshot().items.find((i) => i.id === "toolu_1");
		expect(call?.kind === "tool-call" && call.result?.truncated).toBe(true);
		const answer = await f.full(A, offsets[1] as number, "toolu_1", "stdout");
		expect(answer).toEqual({
			kind: "text",
			text: big,
			cut: false,
			bytes: 30_000,
		});
	});

	it("an answer is never over MESSAGE_BYTES of UTF-8 JSON, even for a CJK output of 900 KB (a line holds it twice, the limit of a line is 2 MiB)", async () => {
		const big = "漢字🚀".repeat(90_000);
		const { f, offsets } = await open([
			bashCall("toolu_1"),
			bashResult("toolu_1", big),
		]);
		const answer = await f.full(A, offsets[1] as number, "toolu_1", "stdout");
		expect(answer).toMatchObject({ kind: "text", cut: true });
		expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(
			MESSAGE_BYTES,
		);
		expect(big.startsWith((answer as { text: string }).text)).toBe(true);
		expect((answer as { bytes: number }).bytes).toBe(Buffer.byteLength(big));
	});

	it("refuses an offset that does not start the item's line", async () => {
		const { f, offsets, file } = await open([
			userText("u1", "hello"),
			bashCall("toolu_1"),
			bashResult("toolu_1", "out"),
		]);
		const gone = { code: "NOT_FOUND" };
		const second = offsets[1] as number;
		// the middle of the line, not its start
		await expect(
			f.full(A, second + 1, "toolu_1", "input"),
		).rejects.toMatchObject(gone);
		// another item's line
		await expect(
			f.full(A, offsets[0] as number, "toolu_1", "input"),
		).rejects.toMatchObject(gone);
		// past the end, negative, fractional
		await expect(
			f.full(A, file.length + 5, "toolu_1", "input"),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(f.full(A, -1, "toolu_1", "input")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(f.full(A, 1.5, "toolu_1", "input")).rejects.toMatchObject({
			code: "INVALID",
		});
		// the right one works
		await expect(f.full(A, second, "toolu_1", "input")).resolves.toMatchObject({
			kind: "text",
		});
	});

	it("a line that is not complete yet is not served", async () => {
		const { f, fake, offsets } = await open([userText("u1", "hello")]);
		const start = fake.files.get(pathOf(A))?.length as number;
		fake.append(pathOf(A), '{"type":"user","uuid":"u2"');
		await expect(f.full(A, start, "u2", "text")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		void offsets;
	});

	it("answers conflict for another Claude session and after /clear", async () => {
		const files = new Map<string, Buffer>([
			[pathOf(A), Buffer.from(userText("u1", "hello"))],
			[pathOf(B), Buffer.from(userText("u2", "second"))],
		]);
		const fake = fakeIo(files, [okA(), resolved(B)]);
		const f = new Follower(fake.io);
		await f.start();
		await expect(f.full(B, 0, "u2", "text")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await f.probeOnce();
		expect(f.sessionId).toBe(B);
		await expect(f.full(A, 0, "u1", "text")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(f.full(B, 0, "u2", "text")).resolves.toMatchObject({
			text: "second",
		});
	});

	it("answers conflict when the file was replaced", async () => {
		const { f, fake } = await open([userText("u1", "hello")]);
		fake.inos.set(pathOf(A), "2");
		await expect(f.full(A, 0, "u1", "text")).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	it("reads a saved output from the session's own tool-results folder", async () => {
		const saved = `.claude/projects/-work-demo/${A}/tool-results/b1.txt`;
		const note = `<persisted-output>\nOutput too large (15.8KB). Full output saved to: /home/u/.claude/projects/-work-demo/${A}/tool-results/b1.txt\n\nPreview`;
		const t = transcript([
			bashCall("toolu_1"),
			bashResult("toolu_1", "", note),
		]);
		const files = new Map<string, Buffer>([
			[pathOf(A), t.file],
			[saved, Buffer.from("the whole \u001b[31mfile\u001b[0m\nsecond line")],
		]);
		const fake = fakeIo(files, [okA()]);
		const f = new Follower(fake.io);
		await f.start();
		const paths: string[] = [];
		const read = fake.io.read.bind(fake.io);
		fake.io.read = async (o) => {
			paths.push(o.path);
			return read(o);
		};
		const answer = await f.full(A, t.offsets[1] as number, "toolu_1", "saved");
		expect(answer).toMatchObject({
			kind: "text",
			text: "the whole file\nsecond line",
			cut: false,
		});
		expect(paths).toContain(saved);
		const call = f.snapshot().items.find((i) => i.id === "toolu_1");
		expect(call?.kind === "tool-call" && call.result?.view?.savedName).toBe(
			"b1.txt",
		);
	});

	it("a saved path of another session or folder is not read", async () => {
		const other = "22222222-2222-4222-8222-222222222222";
		for (const path of [
			`/home/u/.claude/projects/-work-demo/${other}/tool-results/b1.txt`,
			`/home/u/.claude/projects/-elsewhere/${A}/tool-results/b1.txt`,
		]) {
			const note = `<persisted-output>\nOutput too large (1KB). Full output saved to: ${path}\n`;
			const t = transcript([
				bashCall("toolu_1"),
				bashResult("toolu_1", "", note),
			]);
			const fake = fakeIo(new Map([[pathOf(A), t.file]]), [okA()]);
			const f = new Follower(fake.io);
			await f.start();
			const before = fake.reads;
			await expect(
				f.full(A, t.offsets[1] as number, "toolu_1", "saved"),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			// only the transcript line was read, never a file the text named
			expect(fake.reads).toBe(before + 1);
		}
	});

	it("an image part is read from its line and refused for a wrong index", async () => {
		const t = transcript([
			bashCall("toolu_1"),
			asLine({
				type: "user",
				uuid: "r-1",
				message: {
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "toolu_1",
							content: [
								{
									type: "image",
									source: {
										type: "base64",
										media_type: "image/png",
										data: "QUJD",
									},
								},
							],
						},
					],
				},
			}),
		]);
		const fake = fakeIo(new Map([[pathOf(A), t.file]]), [okA()]);
		const f = new Follower(fake.io);
		await f.start();
		await expect(
			f.image(A, t.offsets[1] as number, "toolu_1", 0, 0),
		).resolves.toEqual({
			mediaType: "image/png",
			part: 0,
			parts: 1,
			data: "QUJD",
		});
		await expect(
			f.image(A, t.offsets[1] as number, "toolu_1", 1, 0),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			f.image(A, t.offsets[1] as number, "toolu_1", 0, 9),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			f.image(A, t.offsets[0] as number, "toolu_1", 0, 0),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("an unreachable machine says so in words", async () => {
		const { f, fake } = await open([userText("u1", "hello")]);
		fake.io.read = async () => {
			throw new Error("ssh: no route");
		};
		await expect(f.full(A, 0, "u1", "text")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});
});
