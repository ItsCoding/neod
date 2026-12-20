import { describe, expect, test } from "vitest";
import { isPrivateMac, magicPacket, normalizeMac } from "./mac.js";

describe("normalizeMac", () => {
	test("dashes, upper case and plain hex", () => {
		expect(normalizeMac("AA-BB-CC-DD-EE-FF")).toBe("aa:bb:cc:dd:ee:ff");
		expect(normalizeMac("aabbccddeeff")).toBe("aa:bb:cc:dd:ee:ff");
	});
	test("invalid", () => {
		expect(normalizeMac("aa:bb:cc")).toBeNull();
		expect(normalizeMac("zz:bb:cc:dd:ee:ff")).toBeNull();
	});
});

describe("isPrivateMac", () => {
	test("bit 0x02 of the first octet", () => {
		expect(isPrivateMac("da:a1:19:00:00:01")).toBe(true);
		expect(isPrivateMac("02:42:ac:11:00:02")).toBe(true);
		expect(isPrivateMac("3c:22:fb:00:00:13")).toBe(false);
		expect(isPrivateMac("f0:9f:c2:00:00:1a")).toBe(false);
	});
});

describe("magicPacket", () => {
	test("6 x 0xFF then the MAC 16 times, 102 bytes", () => {
		const p = magicPacket("00:11:22:00:00:01");
		expect(p).toHaveLength(102);
		expect([...p.slice(0, 6)]).toEqual([255, 255, 255, 255, 255, 255]);
		for (let i = 0; i < 16; i++)
			expect([...p.slice(6 + i * 6, 12 + i * 6)]).toEqual([
				0, 0x11, 0x22, 0x00, 0x00, 0x01,
			]);
	});
	test("a MAC in any spelling, and an error for anything else", () => {
		expect(magicPacket("AA-BB-CC-DD-EE-FF")[6]).toBe(0xaa);
		expect(() => magicPacket("nope")).toThrow();
	});
});
