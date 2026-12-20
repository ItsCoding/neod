import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { DropError } from "./errors.js";
import { boundaryOf, parseDisposition, readParts } from "./multipart.js";

const B = "----neoBoundary7MA4YWxkTrZu0gW";

interface Spec {
	name: string;
	filename?: string;
	type?: string;
	data: string | Buffer;
	rawHeaders?: string;
}

function build(parts: Spec[], boundary = B, end = true): Buffer {
	const out: Buffer[] = [];
	for (const p of parts) {
		let head = `--${boundary}\r\n`;
		head +=
			p.rawHeaders ??
			`Content-Disposition: form-data; name="${p.name}"${p.filename !== undefined ? `; filename="${p.filename}"` : ""}\r\n`;
		if (p.type) head += `Content-Type: ${p.type}\r\n`;
		head += "\r\n";
		out.push(Buffer.from(head), Buffer.from(p.data), Buffer.from("\r\n"));
	}
	if (end) out.push(Buffer.from(`--${boundary}--\r\n`));
	return Buffer.concat(out);
}

/** The body as a stream that arrives in pieces of `size` bytes. */
const stream = (data: Buffer, size = 7) =>
	Readable.from(
		(function* () {
			for (let i = 0; i < data.length; i += size)
				yield data.subarray(i, i + size);
		})(),
	);

async function collect(body: Buffer, size = 7, boundary = B) {
	const out: {
		name: string;
		filename?: string;
		type?: string;
		data: Buffer;
	}[] = [];
	for await (const part of readParts(stream(body, size), boundary)) {
		const chunks: Buffer[] = [];
		for await (const piece of part.body) chunks.push(Buffer.from(piece));
		out.push({
			name: part.name,
			filename: part.filename,
			type: part.contentType,
			data: Buffer.concat(chunks),
		});
	}
	return out;
}

const refusal = async (run: () => Promise<unknown>) => {
	const error = await run().then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(DropError);
	expect((error as DropError).status).toBe(400);
	return error as DropError;
};

describe("readParts", () => {
	test.each([1, 2, 3, 7, 64, 100_000])(
		"reads fields and files whatever the pieces are (%i bytes at a time)",
		async (size) => {
			const binary = Buffer.from(
				Array.from({ length: 3000 }, (_, i) => (i * 31) & 0xff),
			);
			const body = build([
				{ name: "text", data: "hello\r\nworld" },
				{
					name: "file",
					filename: "IMG_0001.HEIC",
					type: "image/heic",
					data: binary,
				},
				{ name: "url", data: "https://example.com/?a=b" },
			]);
			const parts = await collect(body, size);
			expect(parts.map((p) => [p.name, p.filename, p.type])).toEqual([
				["text", undefined, undefined],
				["file", "IMG_0001.HEIC", "image/heic"],
				["url", undefined, undefined],
			]);
			expect(parts[0]?.data.toString()).toBe("hello\r\nworld");
			expect(parts[1]?.data.equals(binary)).toBe(true);
			expect(parts[2]?.data.toString()).toBe("https://example.com/?a=b");
		},
	);

	test("a file that holds CRLF, dashes and part of the boundary comes through whole", async () => {
		const tricky = Buffer.from(
			`\r\n--${B.slice(0, 10)}\r\n--\r\n--${B.slice(0, -1)}\r\n\r\n`,
		);
		const parts = await collect(
			build([{ name: "file", filename: "t.bin", data: tricky }]),
			5,
		);
		expect(parts[0]?.data.equals(tricky)).toBe(true);
	});

	test("an empty part, and a part that is only a line break", async () => {
		const parts = await collect(
			build([
				{ name: "a", data: "" },
				{ name: "b", data: "\r\n" },
				{ name: "c", data: "x" },
			]),
			3,
		);
		expect(parts.map((p) => p.data.toString())).toEqual(["", "\r\n", "x"]);
	});

	test("an empty body written without its line break is still empty", async () => {
		const raw = `--${B}\r\nContent-Disposition: form-data; name="a"\r\n\r\n--${B}\r\nContent-Disposition: form-data; name="b"\r\n\r\nB\r\n--${B}--\r\n`;
		const parts = await collect(Buffer.from(raw), 4);
		expect(parts.map((p) => [p.name, p.data.toString()])).toEqual([
			["a", ""],
			["b", "B"],
		]);
	});

	test("a preamble and an epilogue are ignored", async () => {
		const body = Buffer.concat([
			Buffer.from("This is a preamble\r\n"),
			build([{ name: "a", data: "1" }]),
			Buffer.from("epilogue text"),
		]);
		expect((await collect(body, 6)).map((p) => p.data.toString())).toEqual([
			"1",
		]);
	});

	test("a part the caller leaves unread is skipped", async () => {
		const body = build([
			{ name: "skip", data: "x".repeat(5000) },
			{ name: "keep", data: "kept" },
		]);
		const seen: string[] = [];
		for await (const part of readParts(stream(body, 50), B)) {
			if (part.name === "keep") {
				const chunks: Buffer[] = [];
				for await (const p of part.body) chunks.push(Buffer.from(p));
				seen.push(Buffer.concat(chunks).toString());
			}
		}
		expect(seen).toEqual(["kept"]);
	});

	test("a part abandoned half way ends the read with an error", async () => {
		const body = build([
			{ name: "a", data: "x".repeat(5000) },
			{ name: "b", data: "y" },
		]);
		await refusal(async () => {
			for await (const part of readParts(stream(body, 50), B)) {
				for await (const _ of part.body) break;
			}
		});
	});

	test("a body of a million bytes passes in pieces without being held whole", async () => {
		const big = Buffer.alloc(1_000_000, 7);
		let largest = 0;
		let total = 0;
		for await (const part of readParts(
			stream(build([{ name: "file", filename: "b", data: big }]), 65536),
			B,
		)) {
			for await (const piece of part.body) {
				largest = Math.max(largest, piece.length);
				total += piece.length;
			}
		}
		expect(total).toBe(big.length);
		expect(largest).toBeLessThanOrEqual(65536 + B.length + 4);
	});

	test("refuses: no delimiter at all, a body cut off in a header or a part, a missing end", async () => {
		await refusal(() =>
			collect(Buffer.from("just some text, no boundary here")),
		);
		await refusal(() =>
			collect(Buffer.from(`--${B}\r\nContent-Disposition: form-da`)),
		);
		await refusal(() =>
			collect(
				Buffer.from(
					`--${B}\r\nContent-Disposition: form-data; name="a"\r\n\r\nhalf a val`,
				),
			),
		);
		await refusal(() => collect(build([{ name: "a", data: "1" }], B, false)));
		await refusal(() => collect(Buffer.alloc(0)));
	});

	test("refuses a part without a name, without form-data, or with a bad header line", async () => {
		await refusal(() =>
			collect(
				build([
					{
						name: "",
						data: "x",
						rawHeaders: "Content-Disposition: form-data\r\n",
					},
				]),
			),
		);
		await refusal(() =>
			collect(
				build([
					{ name: "", data: "x", rawHeaders: "Content-Type: text/plain\r\n" },
				]),
			),
		);
		await refusal(() =>
			collect(
				build([
					{
						name: "",
						data: "x",
						rawHeaders: 'Content-Disposition: attachment; name="a"\r\n',
					},
				]),
			),
		);
		await refusal(() =>
			collect(
				build([
					{ name: "", data: "x", rawHeaders: "no colon on this line\r\n" },
				]),
			),
		);
	});

	test("refuses a header block over the limit, before it is read to its end", async () => {
		const huge = `Content-Disposition: form-data; name="a"\r\nX-Pad: ${"p".repeat(20_000)}\r\n`;
		await refusal(() =>
			collect(build([{ name: "a", data: "x", rawHeaders: huge }]), 1000),
		);
		// An endless header never ends: the reader gives up at the limit.
		let pulled = 0;
		const endless = Readable.from(
			(function* () {
				yield Buffer.from(
					`--${B}\r\nContent-Disposition: form-data; name="a"\r\nX: `,
				);
				for (;;) {
					pulled += 1000;
					yield Buffer.alloc(1000, 0x61);
				}
			})(),
		);
		await refusal(async () => {
			for await (const part of readParts(endless, B)) void part;
		});
		expect(pulled).toBeLessThan(40_000);
	});

	test("refuses too many parts", async () => {
		const many = Array.from({ length: 12 }, (_, i) => ({
			name: `f${i}`,
			data: "x",
		}));
		await refusal(async () => {
			for await (const part of readParts(stream(build(many), 100), B, {
				maxParts: 10,
			})) {
				for await (const _ of part.body) void _;
			}
		});
	});

	test("a delimiter line with trailing spaces is fine, one with other text is not", async () => {
		const ok = `--${B}  \r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--${B}--\r\n`;
		expect(
			(await collect(Buffer.from(ok))).map((p) => p.data.toString()),
		).toEqual(["1"]);
		const nope = `--${B}EXTRA\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--${B}--\r\n`;
		await refusal(() => collect(Buffer.from(nope)));
	});
});

describe("boundaryOf", () => {
	test.each([
		[`multipart/form-data; boundary=${B}`, B],
		[`multipart/form-data; boundary="${B}"`, B],
		[`Multipart/Form-Data;boundary=abc123`, "abc123"],
		[`multipart/form-data; charset=utf-8; boundary=xyz`, "xyz"],
		["multipart/form-data; boundary=with space inside?", undefined],
		[
			'multipart/form-data; boundary="with space inside?"',
			"with space inside?",
		],
	])("%s", (type, expected) => {
		expect(boundaryOf(type)).toBe(expected);
	});

	test.each([
		undefined,
		"",
		"application/json",
		"multipart/mixed; boundary=x",
		"multipart/form-data",
		"multipart/form-data; boundary=",
		`multipart/form-data; boundary=${"a".repeat(71)}`,
		'multipart/form-data; boundary="bad\r\nvalue"',
		'multipart/form-data; boundary="trailing "',
	])("refuses %s", (type) => {
		expect(boundaryOf(type)).toBeUndefined();
	});
});

describe("parseDisposition", () => {
	test("quoted, plain, escaped and extended forms", () => {
		expect(
			parseDisposition('form-data; name="file"; filename="a b.txt"'),
		).toEqual({
			name: "file",
			filename: "a b.txt",
		});
		expect(parseDisposition("form-data; name=text")).toEqual({
			name: "text",
			filename: undefined,
		});
		expect(
			parseDisposition('form-data; name="f"; filename="say \\"hi\\".txt"')
				.filename,
		).toBe('say "hi".txt');
		expect(
			parseDisposition(
				'form-data; name="f"; filename="fallback.txt"; filename*=UTF-8\'\'r%C3%A9sum%C3%A9.txt',
			).filename,
		).toBe("résumé.txt");
		expect(
			parseDisposition("form-data; name=\"f\"; filename*=UTF-8''%E0%A4%A")
				.filename,
		).toBeUndefined();
	});
});
