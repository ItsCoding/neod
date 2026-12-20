import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { LIMITS } from "./limits.js";
import type { Handlers, OpContext } from "./ops.js";
import { createHelperServer, type ProtocolDeps } from "./protocol.js";

// A long operation (disk.scan) may tell the client how far it is: progress lines before the answer, checked against the
// operation's schema, rate limited and bounded in size. The answer stays the last line.

let dir: string;
let closers: Array<() => void> = [];
let rigs = 0;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-helper-progress-"));
});
afterEach(() => {
	for (const close of closers) close();
	closers = [];
	rmSync(dir, { recursive: true, force: true });
});

const RESULT = {
	root: "/srv",
	fsType: "ext4",
	device: "d",
	total: { disk: 1, size: 1 },
	files: 0,
	dirs: 1,
	unreadable: 0,
	complete: true,
	tree: { name: "/srv", disk: 1, size: 1, dir: true },
};
const ARGS = { root: "/srv", maxMs: 60_000, allowedNas: [] };
const request = `${JSON.stringify({ v: 1, id: "s1", op: "disk.scan", args: ARGS })}\n`;

async function run(
	handler: (ctx: OpContext | undefined) => Promise<unknown>,
	over: Partial<ProtocolDeps> = {},
): Promise<string[]> {
	const handlers = {
		"disk.scan": async (_args: unknown, ctx?: OpContext) => handler(ctx),
	} as unknown as Handlers;
	const helper = createHelperServer({ handlers, audit: () => {}, ...over });
	const socket = join(dir, `h${++rigs}.sock`);
	await new Promise<void>((resolve) => helper.server.listen(socket, resolve));
	closers.push(() => helper.server.close());
	const s = connect(socket);
	let out = "";
	s.on("data", (d) => {
		out += d.toString();
	});
	s.on("error", () => {});
	const closed = new Promise<void>((resolve) => s.on("close", () => resolve()));
	s.write(request);
	await closed;
	return out.split("\n").filter((l) => l !== "");
}

const sample = (bytes: number) => ({ bytes, entries: 1, folder: "/srv/a" });

describe("progress lines of a long operation", () => {
	test("come before the answer, one JSON line each, and the answer is the last line", async () => {
		let t = 0;
		const lines = await run(
			async (ctx) => {
				ctx?.progress?.(sample(1));
				t += 1000;
				ctx?.progress?.(sample(2));
				return RESULT;
			},
			{ clock: () => t },
		);
		expect(lines).toHaveLength(3);
		expect(JSON.parse(lines[0] ?? "")).toEqual({
			v: 1,
			id: "s1",
			progress: sample(1),
		});
		expect(JSON.parse(lines[1] ?? "")).toMatchObject({ progress: sample(2) });
		expect(JSON.parse(lines[2] ?? "")).toMatchObject({ ok: true });
	});

	test("lines faster than the interval are dropped (a fake clock)", async () => {
		const t = 5;
		const lines = await run(
			async (ctx) => {
				for (let i = 0; i < 5; i++) ctx?.progress?.(sample(i));
				return RESULT;
			},
			{ clock: () => t },
		);
		expect(lines).toHaveLength(2);
		expect(JSON.parse(lines[0] ?? "")).toMatchObject({ progress: sample(0) });
	});

	test("a value that does not fit the operation's progress schema is dropped", async () => {
		let t = 0;
		const lines = await run(
			async (ctx) => {
				ctx?.progress?.({ bytes: "many", entries: 1, folder: "" });
				t += 1000;
				ctx?.progress?.({ bytes: 1, entries: 1, folder: "x".repeat(301) });
				t += 1000;
				ctx?.progress?.({ bytes: 1, entries: 1, folder: "", secret: "x" });
				return RESULT;
			},
			{ clock: () => t },
		);
		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0] ?? "")).toMatchObject({ ok: true });
	});

	test("a line larger than the progress limit is dropped", async () => {
		const lines = await run(
			async (ctx) => {
				ctx?.progress?.(sample(1));
				return RESULT;
			},
			{ limits: { ...LIMITS, maxProgressBytes: 20 } },
		);
		expect(lines).toHaveLength(1);
	});

	test("an operation that has no progress schema gets no progress function", async () => {
		const handlers = {
			"helper.ping": async (_a: unknown, ctx?: OpContext) => ({
				version: ctx?.progress === undefined ? "none" : "has",
			}),
		} as unknown as Handlers;
		const helper = createHelperServer({ handlers, audit: () => {} });
		const socket = join(dir, `h${++rigs}.sock`);
		await new Promise<void>((resolve) => helper.server.listen(socket, resolve));
		closers.push(() => helper.server.close());
		const s = connect(socket);
		let out = "";
		s.on("data", (d) => {
			out += d.toString();
		});
		s.on("error", () => {});
		const closed = new Promise<void>((resolve) =>
			s.on("close", () => resolve()),
		);
		s.write(
			`${JSON.stringify({ v: 1, id: "p1", op: "helper.ping", args: {} })}\n`,
		);
		await closed;
		expect(JSON.parse(out.split("\n")[0] ?? "")).toMatchObject({
			result: { version: "none" },
		});
	});
});
