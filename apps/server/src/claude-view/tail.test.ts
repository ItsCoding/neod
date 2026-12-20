import {
	appendFileSync,
	mkdtempSync,
	renameSync,
	rmSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createLineSplitter,
	createOffsetSplitter,
	dropPartialFirstLine,
	OVERSIZE_HEAD_BYTES,
	planTail,
	readAppended,
	type TailState,
} from "./tail.js";

describe("createLineSplitter", () => {
	it("holds a partial last line until its newline arrives", () => {
		const s = createLineSplitter();
		expect(s.push('{"a":1}\n{"b"').lines).toEqual(['{"a":1}']);
		expect(s.pending).toBe(4);
		expect(s.push(":2}\n").lines).toEqual(['{"b":2}']);
		expect(s.pending).toBe(0);
	});

	it("does not split a multi-byte character cut between two chunks", () => {
		const s = createLineSplitter();
		const bytes = Buffer.from("héllo wörld ✓\n", "utf8");
		const cut = bytes.indexOf(0xc3) + 1; // between the two bytes of é
		expect(s.push(bytes.subarray(0, cut)).lines).toEqual([]);
		expect(s.push(bytes.subarray(cut)).lines).toEqual(["héllo wörld ✓"]);
	});

	it("keeps empty lines and handles many lines in one chunk", () => {
		const s = createLineSplitter();
		expect(s.push("a\n\nb\nc\n").lines).toEqual(["a", "", "b", "c"]);
	});

	it("drops an oversize line (up to its newline) and counts it, then goes on", () => {
		const s = createLineSplitter(10);
		const first = s.push("x".repeat(30));
		expect(first).toEqual({ lines: [], oversize: 1 });
		expect(s.push("yyyy\nok\n").lines).toEqual(["ok"]);
	});

	it("drops an oversize line that arrives complete in one chunk", () => {
		const s = createLineSplitter(5);
		expect(s.push("1234567890\nabc\n")).toEqual({
			lines: ["abc"],
			oversize: 1,
		});
	});
});

describe("planTail", () => {
	it("reads a new file from the start, or only its end window when it is big", () => {
		expect(planTail(null, { ino: 1, size: 100 })).toEqual({
			action: "read",
			from: 0,
			to: 100,
			replaced: false,
			dropFirstPartialLine: false,
		});
		expect(
			planTail(null, { ino: 1, size: 10_000 }, { initialWindowBytes: 1000 }),
		).toEqual({
			action: "read",
			from: 9000,
			to: 10_000,
			replaced: false,
			dropFirstPartialLine: true,
		});
		expect(planTail(null, { ino: 1, size: 0 })).toEqual({ action: "idle" });
	});

	it("reads only what was appended, and nothing when the size did not change", () => {
		const prev: TailState = { ino: 7, offset: 500 };
		expect(planTail(prev, { ino: 7, size: 900 })).toMatchObject({
			action: "read",
			from: 500,
			to: 900,
			replaced: false,
		});
		expect(planTail(prev, { ino: 7, size: 500 })).toEqual({ action: "idle" });
	});

	it("starts over when the file shrank or is another file", () => {
		const prev: TailState = { ino: 7, offset: 500 };
		expect(planTail(prev, { ino: 7, size: 100 })).toMatchObject({
			action: "read",
			from: 0,
			replaced: true,
		});
		expect(planTail(prev, { ino: 8, size: 900 })).toMatchObject({
			action: "read",
			from: 0,
			replaced: true,
		});
	});
});

describe("readAppended on a real file", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "cwv-tail-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("follows appends, including a line written in two pieces", async () => {
		const file = join(dir, "s.jsonl");
		writeFileSync(file, '{"n":1}\n{"n":2}\n');
		const holder = { splitter: createLineSplitter() };
		const a = await readAppended(file, null, holder);
		expect(a?.lines).toEqual(['{"n":1}', '{"n":2}']);
		appendFileSync(file, '{"n":3');
		const b = await readAppended(file, a?.state ?? null, holder);
		expect(b?.lines).toEqual([]);
		appendFileSync(file, "}\n");
		const c = await readAppended(file, b?.state ?? null, holder);
		expect(c?.lines).toEqual(['{"n":3}']);
		const d = await readAppended(file, c?.state ?? null, holder);
		expect(d?.lines).toEqual([]);
	});

	it("starts over after a truncation and after the file was replaced", async () => {
		const file = join(dir, "s.jsonl");
		writeFileSync(file, '{"n":1}\n{"n":2}\n');
		const holder = { splitter: createLineSplitter() };
		const a = await readAppended(file, null, holder);
		truncateSync(file, 4);
		const b = await readAppended(file, a?.state ?? null, holder);
		expect(b?.replaced).toBe(true);
		// rewrite as a new file with the same name (rename over it: new inode)
		writeFileSync(join(dir, "new.jsonl"), '{"n":9}\n{"n":10}\n{"n":11}\n');
		renameSync(join(dir, "new.jsonl"), file);
		const c = await readAppended(file, b?.state ?? null, holder);
		expect(c?.replaced).toBe(true);
		expect(c?.lines).toEqual(['{"n":9}', '{"n":10}', '{"n":11}']);
	});

	it("a windowed first read drops the cut first line, even when it spans chunks", async () => {
		const file = join(dir, "big.jsonl");
		const rows = Array.from({ length: 50 }, (_, i) =>
			JSON.stringify({ i, pad: "p".repeat(40) }),
		);
		writeFileSync(file, `${rows.join("\n")}\n`);
		const holder = { splitter: createLineSplitter() };
		const r = await readAppended(file, null, holder, {
			initialWindowBytes: 300,
			maxChunkBytes: 64,
		});
		expect(r?.lines.length).toBeGreaterThan(2);
		expect(r?.lines.every((l) => l.startsWith('{"i":'))).toBe(true);
		expect(r?.lines.at(-1)).toBe(rows.at(-1));
	});

	it("returns null for a file that does not exist (yet)", async () => {
		expect(
			await readAppended(join(dir, "missing.jsonl"), null, {
				splitter: createLineSplitter(),
			}),
		).toBeNull();
	});
});

describe("createOffsetSplitter", () => {
	it("gives every line its byte offset in the file", () => {
		const s = createOffsetSplitter(100);
		const out = s.push(Buffer.from("ab\n\u00e9\ncd"));
		expect(out.lines).toEqual([
			{ offset: 100, text: "ab" },
			{ offset: 103, text: "\u00e9" },
		]);
		expect(s.pending).toBe(2);
		expect(s.push(Buffer.from("\n")).lines).toEqual([
			{ offset: 106, text: "cd" },
		]);
	});

	it("keeps a multi-byte character cut between two chunks and a line that arrives in three", () => {
		const s = createOffsetSplitter(0);
		const bytes = Buffer.from("h\u00e9llo \u{1F680}\nnext\n", "utf8");
		const cut = bytes.indexOf(0xc3) + 1;
		expect(s.push(bytes.subarray(0, cut)).lines).toEqual([]);
		expect(s.push(bytes.subarray(cut, cut + 3)).lines).toEqual([]);
		expect(s.push(bytes.subarray(cut + 3)).lines).toEqual([
			{ offset: 0, text: "h\u00e9llo \u{1F680}" },
			{ offset: 12, text: "next" },
		]);
	});

	it("drops an oversize line up to its newline, counts it once and keeps the offsets right", () => {
		const s = createOffsetSplitter(0, 10);
		const first = s.push(Buffer.from(`${"x".repeat(8)}`));
		expect(first).toMatchObject({ lines: [], oversize: 0 });
		const second = s.push(Buffer.from(`${"x".repeat(8)}\nok\n`));
		expect(second.oversize).toBe(1);
		expect(second.lines).toEqual([{ offset: 17, text: "ok" }]);
		const whole = createOffsetSplitter(0, 10).push(
			Buffer.from(`${"y".repeat(30)}\nok\n`),
		);
		expect(whole).toMatchObject({
			lines: [{ offset: 31, text: "ok" }],
			oversize: 1,
		});
	});

	it("keeps the head and size of a dropped oversize line", () => {
		const s = createOffsetSplitter(0, 1_000);
		const out = s.push(Buffer.from(`${"a".repeat(1_500)}\nok\n`));
		expect(out.oversize).toBe(1);
		expect(out.heads).toEqual([
			{ offset: 0, bytes: 1_500, head: "a".repeat(1_500) },
		]);
		expect(out.lines.map((l) => l.text)).toEqual(["ok"]);
	});

	it("keeps only OVERSIZE_HEAD_BYTES of a head, and the size of a line that arrives in several chunks", () => {
		const s = createOffsetSplitter(100, 100_000);
		const whole = Buffer.from(`${"b".repeat(200_000)}\nnext\n`);
		const first = s.push(whole.subarray(0, 50_000));
		expect(first).toMatchObject({ lines: [], oversize: 0, heads: [] });
		const second = s.push(whole.subarray(50_000, 150_000));
		expect(second.oversize).toBe(0);
		const third = s.push(whole.subarray(150_000));
		expect(third.oversize).toBe(1);
		expect(third.heads[0]).toMatchObject({ offset: 100, bytes: 200_000 });
		expect(third.heads[0]?.head.length).toBe(OVERSIZE_HEAD_BYTES);
		expect(third.lines).toEqual([{ offset: 100 + 200_001, text: "next" }]);
	});
});

describe("dropPartialFirstLine", () => {
	it("drops a cut first line of a window", () => {
		const out = dropPartialFirstLine(Buffer.from("cut\nnext\n"));
		expect(out.rest.toString()).toBe("next\n");
		expect(out.dropped).toBe(4);
	});

	it("drops everything when there is no newline", () => {
		const out = dropPartialFirstLine(Buffer.from("no newline here"));
		expect(out.rest.length).toBe(0);
		expect(out.dropped).toBe(15);
	});
});
