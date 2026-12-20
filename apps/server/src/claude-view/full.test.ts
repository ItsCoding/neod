import { describe, expect, it } from "vitest";
import {
	cutUtf8,
	extractFull,
	extractImage,
	extractSaved,
	FULL_TEXT_BYTES,
	fitAnswer,
	IMAGE_PART_CHARS,
} from "./full.js";
import { sizeOf } from "./model.js";
import { MESSAGE_BYTES } from "./wire.js";

const A = "11111111-1111-4111-8111-111111111111";
const assistant = (content: unknown[]) =>
	JSON.stringify({
		type: "assistant",
		uuid: "u1",
		timestamp: "t",
		message: { id: "m1", role: "assistant", content },
	});
const userResult = (blocks: unknown[], toolUseResult?: unknown) =>
	JSON.stringify({
		type: "user",
		uuid: "u2",
		timestamp: "t",
		message: { role: "user", content: blocks },
		...(toolUseResult !== undefined ? { toolUseResult } : {}),
	});

describe("cutUtf8", () => {
	it("cuts full text at 448 KiB of UTF-8 on a character boundary", () => {
		const text = "漢字🚀".repeat(100_000);
		const out = cutUtf8(text, FULL_TEXT_BYTES);
		expect(out.cut).toBe(true);
		expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(FULL_TEXT_BYTES);
		expect(out.text.at(-1)).not.toMatch(/[\uD800-\uDBFF]/);
		expect(text.startsWith(out.text)).toBe(true);
		// the cut is as late as a whole character allows
		expect(FULL_TEXT_BYTES - Buffer.byteLength(out.text)).toBeLessThan(4);
	});

	it("leaves a text that fits as it is", () => {
		expect(cutUtf8("abc", 3)).toEqual({ text: "abc", cut: false });
		expect(cutUtf8("abc", 2)).toEqual({ text: "ab", cut: true });
		expect(cutUtf8("é", 1)).toEqual({ text: "", cut: true });
	});
});

describe("extractFull", () => {
	it("returns the whole text of a capped assistant block", () => {
		const full = "x".repeat(60_000);
		const line = assistant([
			{ type: "text", text: "short" },
			{ type: "text", text: full },
		]);
		expect(extractFull(line, "u1#1", "text")).toEqual({
			kind: "text",
			text: full,
			cut: false,
			bytes: 60_000,
		});
		expect(extractFull(line, "u1#0", "text")).toMatchObject({ text: "short" });
		expect(extractFull(line, "other", "text")).toBeNull();
	});

	it("answers every field for its item and null for a field that does not apply", () => {
		const out = "o".repeat(30_000);
		const err = "e".repeat(20_000);
		const lines = Array.from({ length: 1_000 }, (_, i) => ` line ${i}`);
		const bash = userResult(
			[{ type: "tool_result", tool_use_id: "toolu_B", content: out }],
			{ stdout: out, stderr: err },
		);
		expect(extractFull(bash, "toolu_B", "result")).toMatchObject({
			kind: "text",
			cut: false,
			bytes: 30_000,
		});
		expect(extractFull(bash, "toolu_B", "stdout")).toMatchObject({
			text: out,
			cut: false,
		});
		expect(extractFull(bash, "toolu_B", "stderr")).toMatchObject({ text: err });
		expect(extractFull(bash, "toolu_B", "patch")).toBeNull();
		expect(extractFull(bash, "toolu_X", "result")).toBeNull();

		const edit = userResult(
			[{ type: "tool_result", tool_use_id: "toolu_E", content: "ok" }],
			{
				filePath: "/w/f",
				structuredPatch: [
					{ oldStart: 1, oldLines: 1000, newStart: 1, newLines: 1000, lines },
				],
			},
		);
		const patch = extractFull(edit, "toolu_E", "patch");
		expect(patch).toMatchObject({ kind: "patch", cut: false });
		expect(patch?.kind === "patch" && patch.hunks[0]?.lines).toHaveLength(
			1_000,
		);

		const write = assistant([
			{
				type: "tool_use",
				id: "toolu_W",
				name: "Write",
				input: { file_path: "/w/f", content: "w".repeat(50_000) },
			},
		]);
		expect(extractFull(write, "toolu_W", "content")).toMatchObject({
			kind: "text",
			bytes: 50_000,
			cut: false,
		});
		const input = extractFull(write, "toolu_W", "input");
		expect(input).toMatchObject({ kind: "text", cut: false });
		expect(input?.kind === "text" && JSON.parse(input.text).file_path).toBe(
			"/w/f",
		);
		const call = assistant([
			{
				type: "tool_use",
				id: "toolu_C",
				name: "Bash",
				input: { command: "x" },
			},
		]);
		expect(extractFull(call, "toolu_C", "content")).toBeNull();
	});

	it("takes the saved path of a persisted output from its text", () => {
		const text = `<persisted-output>\nOutput too large (15.8KB). Full output saved to: /home/u/.claude/projects/-w/${A}/tool-results/b1.txt\n\nPreview`;
		const line = userResult([
			{ type: "tool_result", tool_use_id: "toolu_S", content: text },
		]);
		expect(extractSaved(line, "toolu_S")).toEqual({
			folder: "-w",
			sessionId: A,
			name: "b1.txt",
		});
		expect(extractSaved(line, "toolu_Z")).toBeNull();
		const odd = userResult([
			{
				type: "tool_result",
				tool_use_id: "toolu_S",
				content: `<persisted-output>\nsaved to: /home/u/.claude/projects/-w/${A}/tool-results/../x`,
			},
		]);
		expect(extractSaved(odd, "toolu_S")).toBeNull();
	});
});

describe("fitAnswer", () => {
	it("an answer is never over MESSAGE_BYTES of UTF-8 JSON, even when escaping doubles the text", () => {
		for (const text of [
			"漢字🚀".repeat(200_000),
			'"\n'.repeat(400_000),
			"\u0001".repeat(300_000),
		]) {
			const out = fitAnswer({
				kind: "text",
				text,
				cut: false,
				bytes: Buffer.byteLength(text),
			});
			expect(sizeOf(out)).toBeLessThanOrEqual(MESSAGE_BYTES);
			expect(out).toMatchObject({ cut: true });
			expect(text.startsWith((out as { text: string }).text)).toBe(true);
		}
	});

	it("cuts a patch that is too big at its last lines and says so", () => {
		const lines = Array.from(
			{ length: 20_000 },
			(_, i) => `+${"x".repeat(100)}${i}`,
		);
		const out = fitAnswer({
			kind: "patch",
			cut: false,
			hunks: [
				{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 20_000, lines },
			],
		});
		expect(out.kind).toBe("patch");
		expect(out.cut).toBe(true);
		expect(sizeOf(out)).toBeLessThanOrEqual(MESSAGE_BYTES);
		const kept = out.kind === "patch" ? (out.hunks[0]?.lines ?? []) : [];
		expect(kept.length).toBeGreaterThan(100);
		expect(kept).toEqual(lines.slice(0, kept.length));
	});
});

describe("extractImage", () => {
	const png = (data: string, type = "image/png") => ({
		type: "image",
		source: { type: "base64", media_type: type, data },
	});
	const resultLine = (blocks: unknown[]) =>
		userResult([
			{ type: "tool_result", tool_use_id: "toolu_R", content: blocks },
		]);

	it("returns an image of a Read result in parts that join to the original", () => {
		const data = "QUJD".repeat(256 * 1024); // 1 MiB of base64
		const line = resultLine([{ type: "text", text: "x" }, png(data)]);
		const parts = [0, 1, 2].map((n) => extractImage(line, "toolu_R", 0, n));
		expect(
			parts.every((p) => p?.parts === 3 && p.mediaType === "image/png"),
		).toBe(true);
		expect(parts.map((p) => p?.data).join("")).toBe(data);
		expect(parts[0]?.data.length ?? 0).toBe(IMAGE_PART_CHARS);
	});

	it("takes the image of a user message by its record id", () => {
		const line = JSON.stringify({
			type: "user",
			uuid: "u9",
			message: {
				role: "user",
				content: [{ type: "text", text: "see" }, png("QUJD")],
			},
		});
		expect(extractImage(line, "u9", 0, 0)).toMatchObject({
			data: "QUJD",
			parts: 1,
		});
	});

	it("refuses an svg, broken base64 and an index past the images", () => {
		expect(
			extractImage(resultLine([png("QUJD", "image/svg+xml")]), "toolu_R", 0, 0),
		).toBeNull();
		expect(extractImage(resultLine([png("a$b")]), "toolu_R", 0, 0)).toBeNull();
		expect(extractImage(resultLine([png("QUJD")]), "toolu_R", 1, 0)).toBeNull();
		expect(
			extractImage(resultLine([png("QUJD")]), "toolu_other", 0, 0),
		).toBeNull();
		expect(() =>
			extractImage(resultLine([png("QUJD")]), "toolu_R", 0, 4),
		).toThrow(expect.objectContaining({ code: "INVALID" }));
		expect(extractImage("{not json", "toolu_R", 0, 0)).toBeNull();
	});

	it("refuses an image that decodes to more than 5 MiB", () => {
		const data = "A".repeat(Math.ceil((5 * 1024 * 1024 * 4) / 3) + 8);
		expect(extractImage(resultLine([png(data)]), "toolu_R", 0, 0)).toBeNull();
	});
});
