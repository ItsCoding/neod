import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	dataFrames,
	decodeResize,
	exitFrame,
	FrameDecoder,
	MAX_FRAME_BYTES,
	resizeFrame,
} from "./frames.js";

// The frames of a shell on another box: `[type:1][length:4][bytes]`, type 0 data, 1 resize, 2 the exit code.

describe("shell frames", () => {
	test("data, a resize and an exit code come out as they went in", () => {
		const decoder = new FrameDecoder();
		const wire = Buffer.concat([
			...dataFrames(Buffer.from("ls\r")),
			resizeFrame(120, 40),
			exitFrame(137),
		]);
		const [data, resize, exit] = decoder.push(wire);
		expect(data).toEqual({ type: "data", data: Buffer.from("ls\r") });
		expect(resize?.type).toBe("resize");
		expect(decodeResize(resize?.data as Buffer)).toEqual({
			cols: 120,
			rows: 40,
		});
		expect(exit?.type).toBe("exit");
		expect((exit?.data as Buffer).readInt32BE(0)).toBe(137);
	});

	test("a frame cut into pieces comes out once", () => {
		const decoder = new FrameDecoder();
		const [wire] = dataFrames(Buffer.from("hello"));
		const got = [...(wire as Buffer)].flatMap((byte) =>
			decoder.push(Buffer.from([byte])),
		);
		expect(got).toEqual([{ type: "data", data: Buffer.from("hello") }]);
	});

	test("more bytes than a frame holds go in several frames", () => {
		const frames = dataFrames(Buffer.alloc(MAX_FRAME_BYTES * 2 + 1, 65));
		expect(frames).toHaveLength(3);
		const decoder = new FrameDecoder();
		const total = frames
			.flatMap((f) => decoder.push(f))
			.reduce((sum, f) => sum + f.data.length, 0);
		expect(total).toBe(MAX_FRAME_BYTES * 2 + 1);
	});

	test("no bytes, no frame", () => {
		expect(dataFrames(Buffer.alloc(0))).toEqual([]);
	});

	test.each([
		["an unknown type", [9, 0, 0, 0, 0]],
		["a length over the limit", [0, 0x7f, 0xff, 0xff, 0xff]],
	])("%s is refused", (_what, bytes) => {
		expect(() => new FrameDecoder().push(Buffer.from(bytes))).toThrow(NeoError);
	});

	test.each([
		[0, 24],
		[80, 0],
		[1001, 24],
		[80, 1001],
	])("a size of %s x %s is none", (cols, rows) => {
		const payload = Buffer.alloc(4);
		payload.writeUInt16BE(cols, 0);
		payload.writeUInt16BE(rows, 2);
		expect(decodeResize(payload)).toBeNull();
	});

	test("a resize of the wrong length is none", () => {
		expect(decodeResize(Buffer.alloc(3))).toBeNull();
	});
});
