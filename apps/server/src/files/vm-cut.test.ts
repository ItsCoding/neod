import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	createFakeVm,
	type FakeVm,
} from "../../../../tests/fakes/fake-vm-ssh.js";
import { FilesFailure, FilesService } from "./service.js";
import { createSshExecutor } from "./vm-executor.js";

/** A machine whose `node` is not the helper: what it prints, and how it ends, is up to it. */
const header = (result: object) =>
	`NEOFILES1 ${JSON.stringify({ ok: true, result })}\n`;
const text = (size: number, extra: object = {}) =>
	header({
		kind: "text",
		token: `1:${size}`,
		size,
		mtime: 1,
		mode: 420,
		...extra,
	});
/** Writes `bytes` (a JS array) after the header, then ends with `code`. */
const rogueRead = (head: string, bytes: number[], code: number) =>
	`process.stdout.write(Buffer.concat([Buffer.from(${JSON.stringify(head)}), Buffer.from(${JSON.stringify(bytes)})]), () => process.exit(${code}));`;
const ascii = (value: string) => [...Buffer.from(value)];

let vm: FakeVm | undefined;
let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-cut-"));
});
afterEach(() => {
	vm?.dropAll();
	rmSync(dir, { recursive: true, force: true });
});

function service(rogue?: string) {
	vm = createFakeVm(rogue === undefined ? {} : { rogue });
	return new FilesService({
		executor: createSshExecutor({ driver: () => vm?.driver, target: "vm1" }),
		machine: "vm1",
		user: "vm1",
		maxUploadBytes: 1 << 20,
		quickTimeoutMs: 20_000,
		graceMs: 300,
	});
}

const failure = (promise: Promise<unknown>) =>
	promise.then(
		(value) => {
			throw new Error(`expected a failure, got ${JSON.stringify(value)}`);
		},
		(error: unknown) => error as Error,
	);
const nodeCalls = () => vm?.calls.filter((c) => c[1] === vm?.nodePath).length;

describe("a read that is cut short is never a file", () => {
	test("a short body, then the connection drops (exit 255)", async () => {
		const s = service(rogueRead(text(1000), ascii("0123456789"), 255));
		const error = await failure(s.read("/f"));
		expect(error.message).toContain("cut short");
		// no result, so no token to save with
		expect(nodeCalls()).toBe(1);
	});

	test("a short body, then a clean exit", async () => {
		const s = service(rogueRead(text(1000), ascii("0123456789"), 0));
		expect((await failure(s.read("/f"))).message).toContain("cut short");
	});

	test("a body as long as the header says, but the exit is not clean", async () => {
		const s = service(rogueRead(text(5), ascii("hello"), 255));
		expect((await failure(s.read("/f"))).message).toContain("cut short");
	});

	test("a long body is stopped at the size in the header", async () => {
		const s = service(rogueRead(text(5), ascii("hello world, and more"), 0));
		const error = await failure(s.read("/f"));
		expect(error.message).toContain("sent more data than it should have");
	});

	test("an empty body for a size that is not 0", async () => {
		const s = service(rogueRead(text(5), [], 0));
		expect((await failure(s.read("/f"))).message).toContain("cut short");
	});

	test("a whole body and a clean exit is the file", async () => {
		const s = service(rogueRead(text(5), ascii("hello"), 0));
		expect(await s.read("/f")).toMatchObject({
			kind: "text",
			content: "hello",
			token: "1:5",
			size: 5,
		});
	});

	test("an empty file is an empty text", async () => {
		const s = service(rogueRead(text(0), [], 0));
		expect(await s.read("/f")).toMatchObject({ kind: "text", content: "" });
	});

	test("a byte order mark is kept in the text", async () => {
		const s = service(rogueRead(text(4), [0xef, 0xbb, 0xbf, 0x61], 0));
		const read = await s.read("/f");
		expect(read.kind === "text" && read.content).toBe("﻿a");
	});

	test("a helper that has sent everything and closed its output but does not end is not believed", async () => {
		const s = service(
			`process.stdout.write(${JSON.stringify(text(5))} + "hello"); process.stdout.end(); setInterval(() => {}, 1000);`,
		);
		expect((await failure(s.read("/f"))).message).toContain("cut short");
	});

	test("a UTF-8 sequence cut in two is not text", async () => {
		// "a", then the first byte of a two byte letter: the right length, a broken end
		const s = service(rogueRead(text(2), [0x61, 0xc3], 0));
		const error = await failure(s.read("/f"));
		expect(error).toBeInstanceOf(FilesFailure);
		expect(error.message).toContain("does not make sense");
	});

	test("bytes that are not UTF-8 are not text, whatever the header says", async () => {
		const s = service(rogueRead(text(2), [0xff, 0xfe], 0));
		expect((await failure(s.read("/f"))).message).toContain(
			"does not make sense",
		);
	});

	test("a UTF-8 sequence cut by the connection is short, not text", async () => {
		const s = service(rogueRead(text(4), [0x61, 0xc3], 255));
		expect((await failure(s.read("/f"))).message).toContain("cut short");
	});

	test.each([
		["bigger than the editor takes", text(3 * 1024 * 1024)],
		["negative", text(-1)],
		["fractional", text(1.5)],
		["a string", text("5" as unknown as number)],
		["without a token", text(5, { token: undefined })],
		["with a huge token", text(5, { token: "9".repeat(101) })],
		["with a bad mtime", text(5, { mtime: "now" })],
		["with a bad mode", text(5, { mode: -1 })],
	])("a text header whose size is %s is refused", async (_why, head) => {
		const s = service(rogueRead(head, ascii("hello"), 0));
		const error = await failure(s.read("/f"));
		expect(error.message).toMatch(
			/does not make sense|sent more data than it should have/,
		);
	});

	test("a binary answer has no body", async () => {
		const ok = service(rogueRead(header({ kind: "binary", size: 9 }), [], 0));
		expect(await ok.read("/f")).toEqual({ kind: "binary", size: 9 });
		const body = service(
			rogueRead(header({ kind: "binary", size: 9 }), ascii("abc"), 0),
		);
		expect((await failure(body.read("/f"))).message).toContain(
			"sent more data",
		);
		const unknown = service(
			rogueRead(header({ kind: "weird", size: 9 }), [], 0),
		);
		expect((await failure(unknown.read("/f"))).message).toContain(
			"does not make sense",
		);
	});
});

describe("a call that is cut short in other ways", () => {
	test("a list with a body after its answer is stopped", async () => {
		const s = service(
			rogueRead(
				header({ path: "/", entries: [], truncated: false }),
				ascii("x"),
				0,
			),
		);
		expect((await failure(s.list("/"))).message).toContain("sent more data");
	});

	test("an answer that is cut before its header ends is no answer", async () => {
		const s = service(
			`process.stdout.write('NEOFILES1 {"ok":true,"result":{"path"', () => process.exit(255));`,
		);
		const error = await failure(s.list("/"));
		expect(error.message).not.toContain("undefined");
		expect(error.message.length).toBeGreaterThan(0);
	});
});

describe("refusals and fields from a machine are bounded", () => {
	const refusal = (body: unknown) =>
		`process.stdout.write("NEOFILES1 " + ${JSON.stringify(JSON.stringify(body))} + "\\n");`;

	test("a refusal with a known code and a long message is cut to one line", async () => {
		const s = service(
			refusal({
				ok: false,
				code: "NOT_FOUND",
				message: `first\nsecond\u0007 ${"m".repeat(5000)}`,
			}),
		);
		const error = await failure(s.stat("/x"));
		expect((error as FilesFailure).filesCode).toBe("NOT_FOUND");
		expect(error.message.length).toBeLessThanOrEqual(1000);
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the test is about control characters
		expect(error.message).not.toMatch(/[\u0000-\u001f]/);
		expect(error.message.startsWith("first second")).toBe(true);
	});

	test.each([
		["a code that is not one", { ok: false, code: "WHATEVER", message: "m" }],
		[
			"a code that is a prototype key",
			{ ok: false, code: "__proto__", message: "m" },
		],
		[
			"a code that is a method name",
			{ ok: false, code: "toString", message: "m" },
		],
		["a code that is a number", { ok: false, code: 7, message: "m" }],
		[
			"a message that is not text",
			{ ok: false, code: "IO", message: { a: 1 } },
		],
		["no message", { ok: false, code: "IO" }],
		["ok that is not a boolean", { ok: "yes", result: {} }],
		["null", null],
		["a number", 7],
		["a list", [1, 2]],
		["a result that is not an object", { ok: true, result: "x" }],
	])("a header with %s is refused", async (_why, body) => {
		const s = service(refusal(body));
		const error = await failure(s.stat("/x"));
		expect(error).toBeInstanceOf(FilesFailure);
		expect((error as FilesFailure).filesCode).toBe("IO");
		expect(error.message).toContain("does not make sense");
	});

	test.each([
		["home that is nested", { home: [[[1]]], user: "u" }],
		["home that is a number", { home: 7, user: "u" }],
		["home that is huge", { home: "h".repeat(5000), user: "u" }],
		["a user that is huge", { home: "/h", user: "u".repeat(300) }],
		["no user", { home: "/h" }],
	])("a home answer with %s is refused", async (_why, result) => {
		const s = service(refusal({ ok: true, result }));
		expect((await failure(s.home())).message).toContain("does not make sense");
	});

	const entry = {
		name: "a",
		type: "file",
		size: 1,
		mtime: 1,
		mode: 420,
		link: null,
	};
	test.each([
		["a name of 256 characters", { ...entry, name: "n".repeat(256) }],
		[
			"a name of 256 replacement characters",
			{ ...entry, name: "�".repeat(256) },
		],
		[
			"a link target of 5000 characters",
			{ ...entry, link: { target: "t".repeat(5000), kind: "file" } },
		],
	])("an entry with %s is refused", async (_why, one) => {
		const s = service(
			refusal({
				ok: true,
				result: { path: "/", entries: [one], truncated: false },
			}),
		);
		expect((await failure(s.list("/"))).message).toContain(
			"does not make sense",
		);
	});

	test("an entry at the limits is fine", async () => {
		const s = service(
			refusal({
				ok: true,
				result: {
					path: "/",
					entries: [
						{
							...entry,
							name: "n".repeat(255),
							link: { target: "t".repeat(4096), kind: "file" },
						},
					],
					truncated: false,
				},
			}),
		);
		expect((await s.list("/")).entries).toHaveLength(1);
	});

	test("a listing path of 5000 characters is refused", async () => {
		const s = service(
			refusal({
				ok: true,
				result: { path: "p".repeat(5000), entries: [], truncated: false },
			}),
		);
		expect((await failure(s.list("/"))).message).toContain(
			"does not make sense",
		);
	});

	test("a download whose name is over 255 bytes is refused", async () => {
		const s = service(
			`${refusal({ ok: true, result: { size: 1, mtime: 1, name: "n".repeat(256) } })} setInterval(() => {}, 1000);`,
		);
		expect((await failure(s.download("/f"))).message).toContain(
			"does not make sense",
		);
	});

	test("an upload answer without a size or with a huge name is refused", async () => {
		for (const result of [
			{ name: "x" },
			{ size: 3 },
			{ size: 3, name: "n".repeat(300) },
		]) {
			const s = service(
				`${refusal({ ok: true, result })} process.stdin.resume();`,
			);
			const { Readable } = await import("node:stream");
			const error = await failure(
				s.upload({
					dir,
					name: "x",
					size: 3,
					overwrite: false,
					stream: Readable.from([Buffer.from("abc")]),
				}),
			);
			expect(error.message).toContain("does not make sense");
			vm?.dropAll();
		}
	});

	test("a refused upload (known code) passes through, bounded", async () => {
		const s = service(
			`${refusal({ ok: false, code: "EXISTS", message: "taken" })} process.stdin.resume();`,
		);
		const { Readable } = await import("node:stream");
		const error = await failure(
			s.upload({
				dir,
				name: "x",
				size: 3,
				overwrite: false,
				stream: Readable.from([Buffer.from("abc")]),
			}),
		);
		expect((error as FilesFailure).filesCode).toBe("EXISTS");
	});
});

describe("names that Node decodes from old encodings", () => {
	test("one name of replacement characters does not make the folder unlistable", async () => {
		// readdir turns each byte that is not UTF-8 into U+FFFD, three bytes: a 255 byte name on disk is 765 bytes here
		const entry = {
			type: "file",
			size: 0,
			mtime: 1,
			mode: 420,
			link: null,
		};
		const entries = [
			{ ...entry, name: "�".repeat(100) },
			{ ...entry, name: `${"�".repeat(200)}${"a".repeat(55)}` },
			{ ...entry, name: "ok.txt" },
			{
				...entry,
				type: "symlink",
				name: "l",
				link: { target: "�".repeat(4096), kind: "file" },
			},
		];
		const s = service(
			`process.stdout.write("NEOFILES1 " + ${JSON.stringify(JSON.stringify({ ok: true, result: { path: "/x", entries, truncated: false } }))} + "\\n");`,
		);
		const list = await s.list("/x");
		expect(list.entries.map((e) => e.name.length)).toEqual([100, 255, 6, 1]);
	});
});

describe("a real big folder in a machine", () => {
	test("20 000 entries with 200 character names are listed, cut at the byte budget, not refused as garbled", async () => {
		const many = join(dir, "many");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(many);
		const pad = "n".repeat(200);
		for (let i = 0; i < 20_000; i++)
			writeFileSync(join(many, `${pad}${i}`), "");
		// the real helper, on this file system, over the fake ssh
		const s = service();
		const list = await s.list(many);
		expect(list.truncated).toBe(true);
		expect(list.entries.length).toBeGreaterThan(5000);
		expect(list.entries.length).toBeLessThan(20_000);
		// the whole header is under the machine limit
		expect(JSON.stringify(list).length).toBeLessThan(4 * 1024 * 1024);
	}, 120_000);
});
