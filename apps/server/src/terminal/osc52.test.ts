import { CLIPBOARD_MAX_ENTRY_BYTES } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { MAX_BODY_BYTES, Osc52Parser, type Osc52Result } from "./osc52.js";

const ESC = "\x1b";
const BEL = "\x07";
const ST = `${ESC}\\`;
const b64 = (text: string | Uint8Array) =>
	Buffer.from(text as string).toString("base64");
const osc = (targets: string, data: string, end = BEL) =>
	`${ESC}]52;${targets};${data}${end}`;
const bytes = (text: string) => Buffer.from(text, "latin1");

/** Runs the whole stream through a fresh parser, cut at the given offsets. */
function parse(stream: Uint8Array, cuts: number[] = []): Osc52Result[] {
	const parser = new Osc52Parser();
	const results: Osc52Result[] = [];
	let from = 0;
	for (const cut of [...cuts, stream.length]) {
		results.push(...parser.push(stream.subarray(from, cut)));
		from = cut;
	}
	return results;
}

const copies = (results: Osc52Result[]) =>
	results.flatMap((r) => (r.kind === "copy" ? [r.text] : []));

describe("terminators and targets", () => {
	test.each([
		["BEL", BEL],
		["ST (ESC backslash)", ST],
	])("a copy ended by %s", (_name, end) => {
		expect(parse(bytes(osc("c", b64("hello"), end)))).toEqual([
			{ kind: "copy", text: "hello" },
		]);
	});

	test.each(["c", "p", "s", "", "cp", "pc", "q", "0", "7", "cps01"])(
		"the targets field %j is a write",
		(targets) => {
			expect(copies(parse(bytes(osc(targets, b64("x")))))).toEqual(["x"]);
		},
	);

	test.each(["x", "C", "8", "c ", "-"])(
		"the targets field %j is not one",
		(targets) => {
			expect(parse(bytes(osc(targets, b64("x"))))).toEqual([
				{ kind: "ignored", reason: "malformed" },
			]);
		},
	);

	test("UTF-8 text survives", () => {
		const text = "grüße 日本語 👩‍💻\nline two\ttab";
		expect(copies(parse(Buffer.from(osc("c", b64(text)), "latin1")))).toEqual([
			text,
		]);
	});

	test("bytes that are not UTF-8 decode with replacement characters", () => {
		const raw = Buffer.from([0x68, 0xff, 0xfe, 0x69]);
		expect(copies(parse(bytes(osc("c", b64(raw)))))).toEqual(["h��i"]);
	});

	test("a leading byte order mark is kept", () => {
		expect(copies(parse(bytes(osc("c", b64("\u{feff}x")))))).toEqual([
			"\u{feff}x",
		]);
	});

	test("an empty payload (clear the clipboard) is not a copy", () => {
		expect(parse(bytes(osc("c", "")))).toEqual([
			{ kind: "ignored", reason: "empty" },
		]);
	});

	test("a sequence without a data field is malformed", () => {
		expect(parse(bytes(`${ESC}]52;c${BEL}`))).toEqual([
			{ kind: "ignored", reason: "malformed" },
		]);
	});
});

describe("read queries are never honoured", () => {
	test.each(["c", "p", "", "cp"])("targets %j with ?", (targets) => {
		expect(parse(bytes(osc(targets, "?")))).toEqual([
			{ kind: "ignored", reason: "query" },
		]);
	});

	test("a query is not a copy, with either terminator and when split", () => {
		const stream = bytes(`${osc("c", "?", ST)}${osc("c", "?")}`);
		for (let cut = 0; cut <= stream.length; cut++) {
			const results = parse(stream, [cut]);
			expect(copies(results)).toEqual([]);
			expect(results.map((r) => r.kind)).toEqual(["ignored", "ignored"]);
		}
	});
});

describe("base64", () => {
	test.each([
		["not base64 characters", "!!!!"],
		["a space inside", "aGVs bG8="],
		["a url-safe alphabet", "aGk_"],
		["padding in the middle", "aG=k"],
		["too much padding", "aGk==="],
		["a length of 1 mod 4", "aGVsb"],
	])("%s is malformed", (_name, data) => {
		expect(parse(bytes(osc("c", data)))).toEqual([
			{ kind: "ignored", reason: "malformed" },
		]);
	});

	test("missing padding is accepted", () => {
		expect(copies(parse(bytes(osc("c", "aGk"))))).toEqual(["hi"]);
	});

	test("padding that is present must complete the group", () => {
		expect(parse(bytes(osc("c", "aGk=aGk=")))).toEqual([
			{ kind: "ignored", reason: "malformed" },
		]);
	});
});

describe("size caps", () => {
	test("exactly the largest entry is kept", () => {
		const text = "a".repeat(CLIPBOARD_MAX_ENTRY_BYTES);
		const results = parse(bytes(osc("c", b64(text))));
		expect(copies(results)).toEqual([text]);
	});

	test("one byte more is ignored as oversize", () => {
		const text = "a".repeat(CLIPBOARD_MAX_ENTRY_BYTES + 1);
		expect(parse(bytes(osc("c", b64(text))))).toEqual([
			{ kind: "ignored", reason: "oversize" },
		]);
	});

	test("an oversize entry costs one result, not a buffer, and the next copy still works", () => {
		const parser = new Osc52Parser();
		const huge = bytes(`${ESC}]52;c;${"A".repeat(5_000_000)}`);
		const first = parser.push(huge);
		expect(first).toEqual([{ kind: "ignored", reason: "oversize" }]);
		expect(parser.buffered).toBe(0);
		// More of the same sequence, then its end: nothing more is reported.
		expect(parser.push(bytes(`${"A".repeat(1000)}${BEL}`))).toEqual([]);
		expect(parser.push(bytes(osc("c", b64("after"))))).toEqual([
			{ kind: "copy", text: "after" },
		]);
	});

	test("a sequence that never ends cannot grow memory, and a later escape resynchronises", () => {
		const parser = new Osc52Parser();
		let worst = 0;
		parser.push(bytes(`${ESC}]52;c;`));
		for (let i = 0; i < 200; i++) {
			parser.push(Buffer.alloc(100_000, 0x41));
			worst = Math.max(worst, parser.buffered);
		}
		expect(worst).toBeLessThanOrEqual(MAX_BODY_BYTES);
		expect(parser.buffered).toBe(0);
		// An ordinary escape sequence ends the discard...
		expect(parser.push(bytes(`${ESC}[0m`))).toEqual([]);
		// ...so the next copy is seen.
		expect(parser.push(bytes(osc("c", b64("ok"))))).toEqual([
			{ kind: "copy", text: "ok" },
		]);
	});
});

describe("streaming", () => {
	const stream = bytes(
		[
			"plain text\r\n",
			`${ESC}]0;window title${BEL}`,
			`${ESC}[31mred${ESC}[0m`,
			osc("c", b64("first copy"), ST),
			`${ESC}]8;;https://example.test${ST}link${ESC}]8;;${ST}`,
			`${ESC}]52x;c;${b64("not ours")}${BEL}`,
			osc("p", b64("second copy")),
			"tail",
		].join(""),
	);
	const expected = ["first copy", "second copy"];

	test("in one piece", () => {
		expect(copies(parse(stream))).toEqual(expected);
	});

	test("cut at every single byte boundary", () => {
		for (let cut = 0; cut <= stream.length; cut++) {
			expect(copies(parse(stream, [cut]))).toEqual(expected);
		}
	});

	test("one byte at a time", () => {
		const cuts = Array.from({ length: stream.length - 1 }, (_, i) => i + 1);
		expect(copies(parse(stream, cuts))).toEqual(expected);
	});

	test("cut at every pair of boundaries around the first sequence", () => {
		const start = stream.indexOf(`${ESC}]52;c;`);
		const end = start + osc("c", b64("first copy"), ST).length;
		for (let a = start - 1; a <= end; a++) {
			for (let b = a; b <= end + 1; b++) {
				expect(copies(parse(stream, [a, b]))).toEqual(expected);
			}
		}
	});

	test("another OSC with a similar number is not mistaken for ours", () => {
		const other = bytes(
			`${ESC}]520;c;${b64("no")}${BEL}${ESC}]5;x${BEL}${ESC}]${BEL}${ESC}]1337;File=${"A".repeat(2_000_000)}${BEL}`,
		);
		const parser = new Osc52Parser();
		expect(parser.push(other)).toEqual([]);
		expect(parser.buffered).toBe(0);
	});

	test("a sequence cancelled by CAN or SUB, or broken off by another escape, is not a copy", () => {
		for (const stop of ["\x18", "\x1a", `${ESC}[1m`, `${ESC}A`]) {
			const results = parse(bytes(`${ESC}]52;c;${b64("lost")}${stop}rest`));
			expect(copies(results)).toEqual([]);
		}
	});

	test("a new OSC start inside an unfinished one restarts it", () => {
		const results = parse(
			bytes(`${ESC}]52;c;${b64("lost")}${ESC}]52;c;${b64("kept")}${BEL}`),
		);
		expect(copies(results)).toEqual(["kept"]);
	});

	test("ESC at the very end of a chunk, then ] in the next", () => {
		const parser = new Osc52Parser();
		expect(parser.push(bytes(`x${ESC}`))).toEqual([]);
		expect(parser.push(bytes(`]52;c;${b64("hi")}${BEL}`))).toEqual([
			{ kind: "copy", text: "hi" },
		]);
	});
});
