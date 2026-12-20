import { describe, expect, test } from "vitest";
import {
	ISO_UPLOAD,
	IsoDownloadInput,
	IsoUploadBeginInput,
	IsoUploadBeginResult,
	IsoUploadFinishInput,
	IsoUploadIdInput,
	NAS_UNSET,
	NasSetting,
} from "./iso.js";

const HEX64 = "a".repeat(64);

describe("ISO_UPLOAD", () => {
	test("wire constants are fixed", () => {
		expect(ISO_UPLOAD).toEqual({
			CHUNK_BYTES: 8_388_608,
			MAX_BYTES: 68_719_476_736,
			PATH: "/upload/iso/",
			OFFSET_HEADER: "x-neo-offset",
		});
	});
});

describe("IsoUploadBeginInput", () => {
	const ok = (v: unknown) => IsoUploadBeginInput.safeParse(v).success;
	test("accepts a real name and size up to the limit", () => {
		expect(
			ok({ name: "Win11_24H2_English_x64.iso", sizeBytes: 5_400_000_000 }),
		).toBe(true);
		expect(ok({ name: "a.iso", sizeBytes: ISO_UPLOAD.MAX_BYTES })).toBe(true);
	});
	test.each([
		{ name: "a.iso", sizeBytes: 0 },
		{ name: "a.iso", sizeBytes: ISO_UPLOAD.MAX_BYTES + 1 },
		{ name: "a.iso", sizeBytes: 1.5 },
		{ name: "../a.iso", sizeBytes: 1 },
	])("rejects %j", (v) => {
		expect(ok(v)).toBe(false);
	});
});

describe("upload ids", () => {
	test("an upload id is 32 lowercase hex characters", () => {
		const id = "0123456789abcdef0123456789abcdef";
		expect(
			IsoUploadBeginResult.safeParse({ uploadId: id, chunkBytes: 1 }).success,
		).toBe(true);
		expect(IsoUploadIdInput.safeParse({ uploadId: id }).success).toBe(true);
		for (const bad of [
			id.slice(1),
			id.toUpperCase(),
			`${id.slice(1)}/`,
			"../".repeat(11),
		]) {
			expect(IsoUploadIdInput.safeParse({ uploadId: bad }).success).toBe(false);
		}
	});
	test("finish takes an optional SHA-256", () => {
		const uploadId = "0123456789abcdef0123456789abcdef";
		expect(IsoUploadFinishInput.safeParse({ uploadId }).success).toBe(true);
		expect(
			IsoUploadFinishInput.safeParse({ uploadId, sha256: HEX64 }).success,
		).toBe(true);
		expect(
			IsoUploadFinishInput.safeParse({ uploadId, sha256: "abc" }).success,
		).toBe(false);
	});
});

describe("IsoDownloadInput", () => {
	const base = { name: "a.iso", allowLan: false };
	const ok = (url: string, extra: object = {}) =>
		IsoDownloadInput.safeParse({ ...base, url, ...extra }).success;
	test("accepts http and https URLs", () => {
		expect(ok("https://cdimage.debian.org/debian.iso")).toBe(true);
		expect(ok("http://10.0.0.5/a.iso", { allowLan: true, sha256: HEX64 })).toBe(
			true,
		);
	});
	test.each([
		"file:///etc/passwd",
		"ftp://x/a.iso",
		"javascript:alert(1)",
		"not a url",
		"",
	])("rejects %j", (url) => {
		expect(ok(url)).toBe(false);
	});
	test("rejects a URL over 2048 characters", () => {
		expect(ok(`https://example.org/${"a".repeat(2048)}`)).toBe(false);
	});
});

describe("NAS schemas", () => {
	const set = (over: object) => ({
		mount: "nas",
		folder: "isos",
		includeSubfolders: false,
		...over,
	});

	test("the NAS setting is a share, a relative folder and the subfolder switch", () => {
		expect(NasSetting.safeParse(NAS_UNSET).success).toBe(true);
		expect(NasSetting.safeParse(set({})).success).toBe(true);
		expect(NasSetting.safeParse(set({ folder: "" })).success).toBe(true);
		expect(
			NasSetting.safeParse(
				set({ folder: "iso/linux x", includeSubfolders: true }),
			).success,
		).toBe(true);
		expect(NasSetting.safeParse({ mount: "nas", folder: "" }).success).toBe(
			false,
		);
	});

	test("a NAS folder is relative and plain: no .., ., //, leading or trailing slash, odd characters", () => {
		for (const bad of [
			"/etc",
			"../x",
			"a/../b",
			"a/./b",
			"a//b",
			"a/",
			"/",
			"a\nb",
			"a$b",
			"a'b",
			"ünï",
			"x".repeat(201),
		])
			expect(NasSetting.safeParse(set({ folder: bad })).success, bad).toBe(
				false,
			);
	});

	test("the share name is a valid mount name", () => {
		for (const bad of ["NAS", "a/b", "..", "", "1nas"])
			expect(NasSetting.safeParse(set({ mount: bad })).success, bad).toBe(
				false,
			);
	});
});
