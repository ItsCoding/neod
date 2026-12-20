import { describe, expect, test } from "vitest";
import {
	FILE_PREVIEW_TYPES,
	FILES,
	FileExtractInput,
	FileExtractResult,
	fileExtension,
	previewKindOf,
} from "./files.js";

describe("preview types", () => {
	test.each([
		["a.PNG", "image"],
		["x.tar.mp4", "video"],
		["song.opus", "audio"],
		["doc.pdf", "pdf"],
		["README.md", "markdown"],
		["a.markdown", "markdown"],
	])("%s is shown as %s", (name, kind) => {
		expect(previewKindOf(name)).toBe(kind);
	});

	test.each([
		"a.html",
		"a.xml",
		"a.js",
		"a.txt",
		"Makefile",
		".png",
		"a.",
		"a.svgz",
		// names of an object's own properties are not extensions
		"a.constructor",
		"a.__proto__",
		"a.toString",
	])("%s is not previewed", (name) => {
		expect(previewKindOf(name)).toBeNull();
	});

	test("the extension is the text after the last dot, in lower case", () => {
		expect(fileExtension("a.b.JPeG")).toBe("jpeg");
		expect(fileExtension(".env.PNG")).toBe("png");
		expect(fileExtension(".png")).toBeNull();
		expect(fileExtension("a.")).toBeNull();
		expect(fileExtension("a")).toBeNull();
	});

	test("no content type can run as a page or a script", () => {
		for (const { contentType } of Object.values(FILE_PREVIEW_TYPES)) {
			expect(contentType).toMatch(/^(image|video|audio)\/|^application\/pdf$/);
			expect(contentType).not.toMatch(/html|javascript/);
			if (contentType !== "image/svg+xml") {
				expect(contentType).not.toContain("xml");
			}
		}
	});
});

describe("zip extract limits", () => {
	test("the limits have the documented values", () => {
		expect(FILES.EXTRACT_MAX_ENTRIES).toBe(FILES.FOLDER_UPLOAD_MAX_ENTRIES);
		expect(FILES.EXTRACT_MAX_ENTRIES).toBe(20_000);
		expect(FILES.EXTRACT_MAX_BYTES).toBe(FILES.FOLDER_UPLOAD_MAX_BYTES);
		expect(FILES.EXTRACT_MAX_DEPTH).toBe(32);
		expect(FILES.EXTRACT_RATIO_MAX).toBe(100);
		expect(FILES.EXTRACT_RATIO_FLOOR_BYTES).toBe(1024 * 1024);
		expect(FILES.EXTRACT_LIST_MAX).toBe(500);
	});
});

describe("FileExtractInput", () => {
	const ok = {
		path: "/srv/stacks/web/site.zip",
		target: "folder",
		onConflict: "ask",
		removeZip: true,
	};

	test("accepts a valid input", () => {
		expect(FileExtractInput.safeParse(ok).success).toBe(true);
	});

	test("refuses a relative path", () => {
		expect(
			FileExtractInput.safeParse({ ...ok, path: "web/site.zip" }).success,
		).toBe(false);
	});

	test("refuses an unknown target", () => {
		expect(FileExtractInput.safeParse({ ...ok, target: "there" }).success).toBe(
			false,
		);
	});

	test("refuses an unknown conflict choice", () => {
		expect(
			FileExtractInput.safeParse({ ...ok, onConflict: "merge" }).success,
		).toBe(false);
	});
});

describe("FileExtractResult", () => {
	test("parses a conflicts answer", () => {
		expect(
			FileExtractResult.safeParse({
				status: "conflicts",
				conflicts: ["a.txt"],
				total: 1,
			}).success,
		).toBe(true);
	});

	test("parses a done answer with skipped entries", () => {
		expect(
			FileExtractResult.safeParse({
				status: "done",
				dir: "/srv/stacks/web/site",
				files: 2,
				dirs: 1,
				replaced: 0,
				kept: 0,
				skipped: [{ name: "l", reason: "link" }],
				skippedTotal: 1,
			}).success,
		).toBe(true);
	});

	test("refuses an unknown skip reason", () => {
		expect(
			FileExtractResult.safeParse({
				status: "done",
				dir: "/srv/stacks/web/site",
				files: 0,
				dirs: 0,
				replaced: 0,
				kept: 0,
				skipped: [{ name: "l", reason: "odd" }],
				skippedTotal: 1,
			}).success,
		).toBe(false);
	});
});
