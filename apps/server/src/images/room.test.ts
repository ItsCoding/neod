import { describe, expect, test } from "vitest";
import { convertedRoom, convertLimit } from "./room.js";

const MIB = 2 ** 20;
const GIB = 2 ** 30;

describe("how large the converted file of an image may get", () => {
	test("what can be in the file, never more than the disk, and what QCOW2 needs to keep track of it", () => {
		expect(convertedRoom(10 * GIB, GIB)).toBeGreaterThan(8 * GIB);
		expect(convertedRoom(10 * GIB, GIB)).toBeLessThan(8 * GIB + 16 * MIB);
		// a raw image that is full becomes a little larger
		expect(convertedRoom(2 * GIB, 2 * GIB)).toBeGreaterThan(2 * GIB + MIB);
	});

	test("a file of 384 KiB that claims 4 TiB does not get more than was kept free for it", () => {
		const file = { virtualBytes: 4096 * GIB, fileBytes: 384 * 1024 };
		const reserved = convertedRoom(file.virtualBytes, file.fileBytes);
		expect(convertLimit({ ...file, reserved, free: 500 * GIB })).toBe(reserved);
		expect(reserved).toBeLessThan(2 * GIB);
	});

	test("one that was not checked before may take more than was guessed, but never more than half of what is free", () => {
		const file = { virtualBytes: 40 * GIB, fileBytes: 2 * GIB, reserved: GIB };
		expect(convertLimit({ ...file, free: 100 * GIB })).toBe(
			convertedRoom(40 * GIB, 2 * GIB),
		);
		expect(convertLimit({ ...file, free: 10 * GIB })).toBe(5 * GIB);
		expect(convertLimit({ ...file, free: 0 })).toBe(GIB);
	});
});
