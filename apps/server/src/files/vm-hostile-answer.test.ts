import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	createFakeVm,
	type FakeVm,
} from "../../../../tests/fakes/fake-vm-ssh.js";
import { tooStructured } from "./executor.js";
import { FilesFailure, FilesService } from "./service.js";
import { createSshExecutor } from "./vm-executor.js";

/** A machine whose `node` is not the helper: what it prints is up to it (a compromised VM). */
const KEEP = "process.stdin.resume(); setInterval(() => {}, 1000);";
const headerLine = (header: object) =>
	`process.stdout.write(${JSON.stringify(`NEOFILES1 ${JSON.stringify(header)}\n`)});`;
/** A header the rogue builds itself (it would be too big to put in the script text). */
const builtHeader = (expression: string) =>
	`process.stdout.write("NEOFILES1 " + ${expression} + "\\n");`;
const ENTRY = {
	name: "a",
	type: "file",
	size: 1,
	mtime: 1,
	mode: 420,
	link: null,
};

/**
 * The time limits of the service and of the executor, set so far out that no test of a machine that sends too much can
 * reach them, however starved of CPU the run is: what such a test proves is the size limit that ends the call, and
 * a limit that fails to do so shows as the test's own timeout. A short limit here is a race between the two.
 */
const NO_TIME_LIMIT = 10 * 60_000;

let dir = "";
let vm: FakeVm | undefined;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-hostile-"));
});
afterEach(() => {
	vm?.dropAll();
	rmSync(dir, { recursive: true, force: true });
});

function service(
	rogue: string,
	options: {
		graceMs?: number;
		uploadAnswerMs?: number;
		quickTimeoutMs?: number;
	} = {},
) {
	vm = createFakeVm({ rogue });
	return {
		vm,
		service: new FilesService({
			executor: createSshExecutor({
				driver: () => vm?.driver,
				target: "vm1",
				headerTimeoutMs: NO_TIME_LIMIT,
			}),
			machine: "vm1",
			user: "vm1",
			maxUploadBytes: 1 << 20,
			maxQuick: 4,
			maxTransfers: 2,
			quickTimeoutMs: NO_TIME_LIMIT,
			...options,
		}),
	};
}

const failure = (promise: Promise<unknown>) =>
	promise.then(
		() => {
			throw new Error("expected a failure");
		},
		(error: unknown) => error as Error,
	);

async function until(condition: () => boolean, ms = 30_000) {
	const end = Date.now() + ms;
	while (!condition() && Date.now() < end) {
		await new Promise((r) => setTimeout(r, 20));
	}
}

describe("tooStructured", () => {
	test("counts objects and arrays outside strings, and stops at the limit", () => {
		expect(tooStructured('{"a":[1,{"b":2}]}', 0, 3)).toBe(false);
		expect(tooStructured('{"a":[1,{"b":2}]}', 0, 2)).toBe(true);
		// braces inside strings (and escaped quotes) are text
		expect(tooStructured('{"a":"{{{{[[[[ \\" {{"}', 0, 1)).toBe(false);
		expect(tooStructured("{".repeat(1000), 0, 999)).toBe(true);
		// the start offset skips the mark
		expect(tooStructured("NEOFILES1 {}", 10, 1)).toBe(false);
	});
});

describe("a machine whose answer is built to cost memory", () => {
	test("200 000 empty entries (0.6 MiB) are refused before they are parsed", async () => {
		const t = service(
			builtHeader(
				'JSON.stringify({ ok: true, result: { path: "/", entries: Array.from({ length: 200000 }, () => ({})), truncated: false } })',
			),
		);
		const before = process.memoryUsage().heapUsed;
		const error = await failure(t.service.list(dir));
		expect(error).toBeInstanceOf(NeoError);
		expect(error.message).toContain("too complex");
		// the unchecked path costs hundreds of MiB
		expect(process.memoryUsage().heapUsed - before).toBeLessThan(
			80 * 1024 * 1024,
		);
		expect(t.vm.killed).toBeGreaterThan(0);
	});

	test("a header of 16 MiB is refused at the limit without being read to the end", async () => {
		const t = service(
			builtHeader(
				'JSON.stringify({ ok: true, result: { path: "x".repeat(16 * 1024 * 1024) } })',
			) + KEEP,
		);
		const before = process.memoryUsage().heapUsed;
		const error = await failure(t.service.stat(dir));
		expect(error.message).toContain("garbled");
		expect(process.memoryUsage().heapUsed - before).toBeLessThan(
			80 * 1024 * 1024,
		);
		expect(t.vm.killed).toBeGreaterThan(0);
	}, 120_000);

	test("deeply nested arrays are refused before they are parsed", async () => {
		const t = service(
			builtHeader('"[".repeat(1000000) + "]".repeat(1000000)') + KEEP,
		);
		const error = await failure(t.service.stat(dir));
		// a million brackets are 2 MB: under the size limit, over the structure limit
		expect(error.message).toContain("too complex");
		expect(t.vm.killed).toBeGreaterThan(0);
	});

	test("a listing with more than the most entries is refused as a whole", async () => {
		const t = service(
			builtHeader(
				`JSON.stringify({ ok: true, result: { path: "/", entries: Array.from({ length: 20001 }, () => (${JSON.stringify(ENTRY)})), truncated: false } })`,
			),
		);
		const error = await failure(t.service.list(dir));
		expect(error).toBeInstanceOf(NeoError);
		expect(error.message).toContain("vm1 sent more data than it should have");
	}, 30_000);

	test("a listing of exactly the most entries is fine", async () => {
		const t = service(
			builtHeader(
				`JSON.stringify({ ok: true, result: { path: "/", entries: Array.from({ length: 20000 }, () => (${JSON.stringify(ENTRY)})), truncated: false } })`,
			),
		);
		const list = await t.service.list(dir);
		expect(list.entries).toHaveLength(20000);
	}, 30_000);

	test.each([
		["an empty entry", [{}]],
		["a type that is not one", [{ ...ENTRY, type: "socket" }]],
		["a negative size", [{ ...ENTRY, size: -1 }]],
		["a link that is a string", [{ ...ENTRY, link: "x" }]],
		["an entry that is a number", [7]],
	])("a listing with %s is refused", async (_why, entries) => {
		const t = service(
			headerLine({
				ok: true,
				result: { path: "/", entries, truncated: false },
			}),
		);
		const error = await failure(t.service.list(dir));
		expect(error).toBeInstanceOf(FilesFailure);
		expect(error.message).toContain("does not make sense");
	});

	test.each([
		[
			"more entries than a tree may hold",
			{
				entries: Array.from({ length: 501 }, () => ({
					path: "a",
					type: "file",
					size: 1,
				})),
				truncated: false,
			},
		],
		[
			"an entry without a path",
			{ entries: [{ type: "file", size: 1 }], truncated: false },
		],
		[
			"a type that is not one",
			{ entries: [{ path: "a", type: "socket", size: 1 }], truncated: false },
		],
		[
			"a negative size",
			{ entries: [{ path: "a", type: "file", size: -1 }], truncated: false },
		],
		["no truncated flag", { entries: [] }],
		["entries that are not a list", { entries: "x", truncated: false }],
	])("a tree with %s is refused", async (_why, result) => {
		const t = service(headerLine({ ok: true, result }));
		const error = await failure(t.service.tree("/x", 2, 500));
		expect(error).toBeInstanceOf(FilesFailure);
		expect(error.message).toContain("does not make sense");
	});

	const HIT = { path: "a", line: 1, text: "t", before: null, after: null };
	const TAIL = { truncated: false, skippedLarge: 0, skippedBinary: 0 };
	test.each([
		[
			"more hits than a search may return",
			{ matches: Array.from({ length: 201 }, () => HIT), ...TAIL },
		],
		[
			"a hit without a line number",
			{ matches: [{ ...HIT, line: undefined }], ...TAIL },
		],
		[
			"a hit with a line that is not text",
			{ matches: [{ ...HIT, text: 5 }], ...TAIL },
		],
		[
			"a context line that is not text or null",
			{ matches: [{ ...HIT, before: 5 }], ...TAIL },
		],
		[
			"a line longer than the helper cuts at",
			{ matches: [{ ...HIT, text: "x".repeat(1001) }], ...TAIL },
		],
		["no counts", { matches: [], truncated: false }],
	])("a search with %s is refused", async (_why, result) => {
		const t = service(headerLine({ ok: true, result }));
		const error = await failure(
			t.service.grep({
				path: "/x",
				pattern: "a",
				literal: true,
				glob: null,
				skip: [],
				maxMatches: 200,
			}),
		);
		expect(error).toBeInstanceOf(FilesFailure);
		expect(error.message).toContain("does not make sense");
	});

	test.each([
		["stat", (s: FilesService) => s.stat("/x")],
		["list", (s: FilesService) => s.list("/x")],
		["tree", (s: FilesService) => s.tree("/x", 2, 500)],
	])("a %s answer that is not an object is refused", async (_op, run) => {
		const t = service(headerLine({ ok: true, result: [1, 2, 3] }));
		const error = await failure(run(t.service));
		expect(error.message).toContain("does not make sense");
	});

	const INFO = { ...ENTRY, uid: 1, gid: 1, owner: "a", group: null };
	test.each([
		["an owner that is a number", { ...INFO, owner: 5 }],
		["a group that is missing", { ...INFO, group: undefined }],
		["a negative uid", { ...INFO, uid: -1 }],
		["no gid", { ...INFO, gid: undefined }],
		["an owner longer than a name", { ...INFO, owner: "x".repeat(256) }],
		["no entry", { uid: 1, gid: 1, owner: null, group: null }],
	])("an info answer with %s is refused", async (_why, result) => {
		const t = service(headerLine({ ok: true, result }));
		const error = await failure(t.service.info("/x"));
		expect(error).toBeInstanceOf(FilesFailure);
		expect(error.message).toContain("does not make sense");
	});

	const COUNT = {
		bytes: 1,
		files: 1,
		folders: 0,
		unreadable: 0,
		complete: true,
	};
	test.each([
		["no complete flag", { ...COUNT, complete: undefined }],
		["a fraction of a file", { ...COUNT, files: 1.5 }],
		["negative bytes", { ...COUNT, bytes: -1 }],
		["no folders", { ...COUNT, folders: undefined }],
		["a text for unreadable", { ...COUNT, unreadable: "0" }],
	])("a count answer with %s is refused", async (_why, result) => {
		const t = service(headerLine({ ok: true, result }));
		const error = await failure(t.service.count("/x"));
		expect(error).toBeInstanceOf(FilesFailure);
		expect(error.message).toContain("does not make sense");
	});

	const PART = {
		size: 1,
		total: 3,
		start: 0,
		unsatisfiable: false,
		mtime: 1,
		name: "a",
	};
	test.each([
		["no total", { ...PART, total: undefined }],
		["more bytes than the file has", { ...PART, size: 5 }],
		["a part that ends past the file", { ...PART, start: 2, size: 2 }],
		["a negative start", { ...PART, start: -1 }],
		["no flag", { ...PART, unsatisfiable: undefined }],
		["bytes for an unsatisfiable range", { ...PART, unsatisfiable: true }],
	])("a preview with %s is refused", async (_why, result) => {
		const t = service(headerLine({ ok: true, result }));
		const error = await failure(t.service.preview("/x", null));
		expect(error).toBeInstanceOf(FilesFailure);
		expect(error.message).toContain("does not make sense");
	});

	test("a save answer without a status is refused", async () => {
		const t = service(headerLine({ ok: true, result: { nope: 1 } }));
		const error = await failure(
			t.service.save({ path: "/x", content: "a", token: "1:1", force: false }),
		);
		expect(error.message).toContain("does not make sense");
	});
});

describe("a machine whose helper stays after its answer", () => {
	test("one that refused (not ok) is stopped after the grace", async () => {
		const t = service(
			headerLine({ ok: false, code: "NOT_FOUND", message: "nope" }) + KEEP,
			{ graceMs: 200 },
		);
		const error = await failure(t.service.stat("/x"));
		expect((error as FilesFailure).filesCode).toBe("NOT_FOUND");
		expect(t.vm.running).toBe(1);
		await until(() => t.vm.running === 0);
		expect(t.vm.running).toBe(0);
		expect(t.vm.killed).toBe(1);
	});

	test("one that answered but never ends its output fails at the time limit and is stopped", async () => {
		const t = service(headerLine({ ok: true, result: ENTRY }) + KEEP, {
			graceMs: 200,
			quickTimeoutMs: 300,
		});
		const error = await failure(t.service.stat("/x"));
		expect(error.message).toContain("did not answer in time");
		await until(() => t.vm.running === 0);
		expect(t.vm.running).toBe(0);
	});

	test("one whose output ends but which goes on running is stopped after the grace", async () => {
		const t = service(
			`${headerLine({ ok: true, result: ENTRY })} process.stdout.end(); ${KEEP}`,
			{ graceMs: 200 },
		);
		await t.service.stat("/x");
		await until(() => t.vm.running === 0);
		expect(t.vm.running).toBe(0);
	});

	test("one that sent a banner and garbage is stopped", async () => {
		const t = service(
			`process.stdout.write("welcome\\nNEOFILES1 {oops\\n"); ${KEEP}`,
			{
				graceMs: 200,
			},
		);
		const error = await failure(t.service.stat("/x"));
		expect(error.message).toContain("garbled");
		await until(() => t.vm.running === 0);
		expect(t.vm.running).toBe(0);
	});

	test("four calls leave no process behind", async () => {
		const t = service(
			headerLine({ ok: false, code: "NOT_FOUND", message: "nope" }) + KEEP,
			{ graceMs: 200 },
		);
		await Promise.all(
			[1, 2, 3, 4].map((i) => failure(t.service.stat(`/x${i}`))),
		);
		await until(() => t.vm.running === 0);
		expect(t.vm.running).toBe(0);
	});

	test("a call that timed out is stopped at once", async () => {
		vm = createFakeVm({ rogue: KEEP });
		const service = new FilesService({
			executor: createSshExecutor({ driver: () => vm?.driver, target: "vm1" }),
			machine: "vm1",
			user: "vm1",
			maxUploadBytes: 1 << 20,
			quickTimeoutMs: 200,
			graceMs: 200,
		});
		const error = await failure(service.stat("/x"));
		expect(error.message).toContain("did not answer in time");
		await until(() => vm?.running === 0);
		expect(vm.running).toBe(0);
	});
});

describe("an upload to a machine whose helper never answers", () => {
	test("is stopped after the deadline and frees its slot", async () => {
		const t = service(KEEP, { uploadAnswerMs: 300 });
		for (let i = 0; i < 3; i++) {
			const error = await failure(
				t.service.upload({
					dir,
					name: `x${i}`,
					size: 3,
					overwrite: false,
					stream: Readable.from([Buffer.from("abc")]),
				}),
			);
			// the slot of the one before was given back: never "too many transfers"
			expect(error.message).toContain("vm1 did not answer in time");
		}
		await until(() => t.vm.running === 0);
		expect(t.vm.running).toBe(0);
	});

	test("an upload still being sent is not stopped by the deadline", async () => {
		const t = service(KEEP, { uploadAnswerMs: 200 });
		const slow = new Readable({
			read() {},
		});
		const promise = failure(
			t.service.upload({
				dir,
				name: "slow",
				size: 6,
				overwrite: false,
				stream: slow,
			}),
		);
		slow.push(Buffer.from("abc"));
		// longer than the deadline, with the body not complete
		await new Promise((r) => setTimeout(r, 600));
		expect(t.vm.killed).toBe(0);
		slow.push(Buffer.from("def"));
		slow.push(null);
		const error = await promise;
		expect(error.message).toContain("did not answer in time");
	});
});
