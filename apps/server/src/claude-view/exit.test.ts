import { appendFile, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMockTerminal } from "@neo/host";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	appendTurns,
	type Generated,
	writeBigTranscript,
} from "./fixtures/generate.js";
import { ClaudeViewService, type Timers } from "./service.js";
import type { HistoryPage, SnapshotMessage, ViewMessage } from "./wire.js";

// The automated end-to-end test: a 22 MB transcript is opened through the mock driver's real read script (a real
// /bin/sh under a temp HOME), paged back completely, followed while it grows, through /compact and through /clear.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const here = dirname(fileURLToPath(import.meta.url));
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const PATH_A = `.claude/projects/-work-demo/${A}.jsonl`;
const PATH_B = `.claude/projects/-work-demo/${B}.jsonl`;
const TARGET = 22 * 1024 * 1024;
const MESSAGE_BYTES = 512 * 1024;

const probeOut = (id: string) =>
	[
		"pane 100",
		`reg ${JSON.stringify({ pid: 102, sessionId: id, cwd: "/work/demo", startedAt: 1, status: "idle", version: "2.1.349" })}`,
		"ps 100 1",
		"ps 102 100",
		"end",
		"",
	].join("\n");

/** Manual timers (as in service.test.ts): `run(ms)` moves the clock and fires what is due, letting promises settle. */
function fakeTimers() {
	let now = 0;
	let nextId = 1;
	const pending = new Map<number, { at: number; fn: () => void }>();
	const settle = async () => {
		for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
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

let home: string;
let generated: Generated;
let current = A;
let svc: ClaudeViewService;
const clock = fakeTimers();
/** What the reader handed back: opening a big transcript is a bounded amount of work, whatever the machine's load is. */
const read = { bytes: 0, calls: 0 };
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

beforeAll(async () => {
	home = await mkdtemp(join(tmpdir(), "neo-claude-exit-"));
	await mkdir(join(home, dirname(PATH_A)), { recursive: true });
	generated = await writeBigTranscript(join(home, PATH_A), TARGET, {
		sessionId: A,
	});
	const mock = createMockTerminal(undefined, {
		env: { PATH: process.env.PATH, HOME: home },
	});
	svc = new ClaudeViewService({
		driver: () => ({
			runScript: async () => ({
				code: 0,
				stdout: probeOut(current),
				stderr: "",
			}),
			readClaudeTranscript: async (options) => {
				if (!mock.readClaudeTranscript) throw new Error("no reader");
				const result = await mock.readClaudeTranscript(options);
				read.bytes += result?.bytes.length ?? 0;
				read.calls += 1;
				return result;
			},
		}),
		timers: clock.timers,
	});
});

afterAll(async () => {
	svc?.stop();
	await rm(home, { recursive: true, force: true });
});

/**
 * What the viewer receives until `done` says enough. The reader is a real /bin/sh, which the fake clock cannot wait for, so
 * each round moves the clock one poll on and gives the processes a moment of real time; the whole wait is bounded.
 */
async function receive(
	handle: { drain(): ViewMessage[] },
	done: (all: ViewMessage[]) => boolean,
): Promise<ViewMessage[]> {
	const all: ViewMessage[] = [];
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		await clock.run(750);
		await new Promise((resolve) => setTimeout(resolve, 30));
		all.push(...handle.drain());
		if (done(all)) break;
	}
	return all;
}

const kinds = (messages: ViewMessage[]) =>
	messages.flatMap((m) =>
		m.type === "patches"
			? m.patches.flatMap((p) => (p.op === "append" ? [p.item] : []))
			: [],
	);

describe("the chat view over a big transcript", () => {
	it("opens a 22 MB transcript by reading a bounded tail of it, not the file", async () => {
		expect(generated.bytes).toBeGreaterThanOrEqual(TARGET);
		// This was a wall-clock check (under 2 s) and failed on a loaded machine whenever other test files ran beside it.
		// The time is the work (bytes read, reads made) over the speed of the machine: the work does not depend on the load.
		read.bytes = 0;
		read.calls = 0;
		const started = performance.now();
		const handle = await svc.open("host", "abcdefghij");
		const [snapshot] = handle.drain();
		const ms = performance.now() - started;
		console.info(
			`exit: opened ${(generated.bytes / 1048576).toFixed(1)} MB (${generated.lines} lines) in ${ms.toFixed(0)} ms, ${read.calls} reads, ${(read.bytes / 1048576).toFixed(2)} MB read`,
		);
		expect(read.bytes).toBeLessThanOrEqual(generated.bytes / 4);
		expect(read.calls).toBeLessThanOrEqual(4);
		expect(snapshot).toMatchObject({ type: "snapshot", sessionId: A });
		expect(size(snapshot)).toBeLessThanOrEqual(MESSAGE_BYTES);
		expect((snapshot as SnapshotMessage).items.length).toBeLessThanOrEqual(200);
		expect((snapshot as SnapshotMessage).olderCursor).not.toBeNull();
		handle.close();
	});

	it("pages the whole 22 MB transcript back without loss, doubles or an answer over 512 KiB", async () => {
		const handle = await svc.open("host", "abcdefghij");
		const [first] = handle.drain();
		const snapshot = first as SnapshotMessage;
		const pages: HistoryPage[] = [];
		let cursor = snapshot.olderCursor;
		const started = performance.now();
		while (cursor !== null) {
			const page = await svc.history("host", "abcdefghij", A, cursor);
			expect(size(page)).toBeLessThanOrEqual(MESSAGE_BYTES);
			expect(page.omitted).toBe(0);
			pages.push(page);
			cursor = page.cursor;
		}
		console.info(
			`exit: paged back ${pages.length} pages in ${(performance.now() - started).toFixed(0)} ms`,
		);
		// oldest page first; the first occurrence of an id wins (a page may repeat what the previous one ended with)
		const seen = new Set<string>();
		const all = [
			...pages.reverse().flatMap((p) => p.items),
			...snapshot.items,
		].filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)));
		const prompts = all.flatMap((item) =>
			item.kind === "user-message" && item.origin === "human"
				? [item.text]
				: [],
		);
		expect(prompts).toEqual(generated.userMessages);
		handle.close();
	});

	it("follows a live unattended session: appended turns arrive as patches in order", async () => {
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		const added = await appendTurns(join(home, PATH_A), generated, 3, A);
		generated.userMessages.push(...added);
		const messages = await receive(
			handle,
			(all) =>
				kinds(all).filter((i) => i.kind === "user-message").length >=
				added.length,
		);
		expect(messages.every((m) => m.type === "patches")).toBe(true);
		const prompts = kinds(messages).flatMap((item) =>
			item.kind === "user-message" ? [item.text] : [],
		);
		expect(prompts).toEqual(added);
		handle.close();
	});

	it("/compact in the live file arrives as a compact row and a notice, the summary is no message", async () => {
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		const common = { isSidechain: false, sessionId: A, version: "2.1.349" };
		await appendFile(
			join(home, PATH_A),
			`${[
				{
					...common,
					parentUuid: null,
					type: "system",
					subtype: "compact_boundary",
					content: "Conversation compacted",
					isMeta: false,
					uuid: "s-compact",
					timestamp: "2026-02-01T00:00:00.000Z",
					level: "info",
					compactMetadata: {
						trigger: "manual",
						preTokens: 150000,
						postTokens: 12000,
					},
				},
				{
					...common,
					parentUuid: "s-compact",
					type: "user",
					message: {
						role: "user",
						content:
							"This session is being continued from a previous conversation. Summary: ...",
					},
					isCompactSummary: true,
					uuid: "u-compact",
					timestamp: "2026-02-01T00:00:01.000Z",
				},
			]
				.map((record) => JSON.stringify(record))
				.join("\n")}\n`,
		);
		const items = kinds(await receive(handle, (all) => kinds(all).length >= 2));
		expect(items.map((item) => item.kind)).toEqual(["compact", "notice"]);
		handle.close();
	});

	it("/clear switches to the new session with a fresh snapshot", async () => {
		await copyFile(
			join(here, "fixtures/session-clear-b.jsonl"),
			join(home, PATH_B),
		);
		const handle = await svc.open("host", "abcdefghij");
		handle.drain();
		current = B;
		const messages = await receive(handle, (all) =>
			all.some((m) => m.type === "snapshot"),
		);
		const snapshot = messages.find((m) => m.type === "snapshot") as
			| SnapshotMessage
			| undefined;
		expect(snapshot?.sessionId).toBe(B);
		expect(
			snapshot?.items.some(
				(item) => item.kind === "user-message" && item.text === "after clear",
			),
		).toBe(true);
		expect(handle.sessionId).toBe(B);
		handle.close();
	});
});
