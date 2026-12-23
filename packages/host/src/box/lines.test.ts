import { PassThrough, Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { LineError, LineReader } from "./lines.js";

const collect = async (stream: Readable): Promise<Buffer> => {
	const parts: Buffer[] = [];
	for await (const chunk of stream) parts.push(chunk as Buffer);
	return Buffer.concat(parts);
};

describe("LineReader", () => {
	test("reads lines across chunk borders and ends with null", async () => {
		const source = new PassThrough();
		const reader = new LineReader(source, 100);
		source.write('{"a"');
		source.write(":1}\n{");
		source.write('"b":2}\n');
		source.end();
		expect(await reader.readLine()).toBe('{"a":1}');
		expect(await reader.readLine()).toBe('{"b":2}');
		expect(await reader.readLine()).toBeNull();
	});

	test("a line over the limit is an error, with or without its newline", async () => {
		const withNewline = new LineReader(
			Readable.from([Buffer.from(`${"x".repeat(11)}\n`)]),
			10,
		);
		await expect(withNewline.readLine()).rejects.toBeInstanceOf(LineError);
		const without = new LineReader(
			Readable.from([Buffer.from("y".repeat(50))]),
			10,
		);
		await expect(without.readLine()).rejects.toThrow("line too long");
	});

	test("a line of exactly the limit is fine", async () => {
		const reader = new LineReader(
			Readable.from([Buffer.from(`${"x".repeat(10)}\n`)]),
			10,
		);
		expect(await reader.readLine()).toBe("x".repeat(10));
	});

	test("a closed source without a final newline ends the reading", async () => {
		const reader = new LineReader(Readable.from([Buffer.from("half")]), 10);
		expect(await reader.readLine()).toBeNull();
	});

	test("waits for a line that is not there yet", async () => {
		const source = new PassThrough();
		const reader = new LineReader(source, 100);
		const pending = reader.readLine();
		setTimeout(() => source.write("late\n"), 10);
		expect(await pending).toBe("late");
	});

	test("takeover hands the bytes after the last line over untouched", async () => {
		const source = new PassThrough();
		const reader = new LineReader(source, 100);
		const payload = Buffer.from([0x0a, 0xff, 0x00, 0x0a, 0x0a, 0x80]);
		source.write(Buffer.concat([Buffer.from('{"ok":true}\n'), payload]));
		expect(await reader.readLine()).toBe('{"ok":true}');
		const rest = reader.takeover();
		source.write(Buffer.from("more"));
		source.end();
		expect(
			(await collect(rest)).equals(
				Buffer.concat([payload, Buffer.from("more")]),
			),
		).toBe(true);
	});

	test("takeover after the source ended still returns what was buffered", async () => {
		const reader = new LineReader(
			Readable.from([Buffer.from("one\ntwo")]),
			100,
		);
		expect(await reader.readLine()).toBe("one");
		await new Promise((r) => setTimeout(r, 20));
		expect((await collect(reader.takeover())).toString()).toBe("two");
	});

	test("a source error ends the reading", async () => {
		const source = new PassThrough();
		const reader = new LineReader(source, 100);
		const pending = reader.readLine();
		source.destroy(new Error("boom"));
		expect(await pending).toBeNull();
	});
});
