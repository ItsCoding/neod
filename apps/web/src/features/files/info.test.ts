import type { FileEntry } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { formatBytes } from "@/lib/format";
import { countText, octal, typeText } from "./info";

const entry = (name: string, extra: Partial<FileEntry> = {}): FileEntry => ({
	name,
	type: "file",
	size: 1,
	mtime: 0,
	mode: 0o644,
	link: null,
	...extra,
});
const linkTo = (kind: "file" | "dir" | "other" | "broken") =>
	entry("l", { type: "symlink", link: { target: "t", kind } });

it("octal is four digits of the permission bits", () => {
	expect(octal(0o755)).toBe("0755");
	expect(octal(0o4755)).toBe("4755");
	expect(octal(0o100644)).toBe("0644");
});

describe("typeText", () => {
	it.each<[FileEntry, string]>([
		[entry("d", { type: "dir" }), "Folder"],
		[entry("d.png", { type: "dir" }), "Folder"],
		[linkTo("dir"), "Link to a folder"],
		[linkTo("file"), "Link to a file"],
		[linkTo("broken"), "Broken link"],
		[linkTo("other"), "Link"],
		[entry("s", { type: "other" }), "Special file"],
		[entry("a.png"), "Image"],
		[entry("a.mp4"), "Video"],
		[entry("a.mp3"), "Audio"],
		[entry("a.pdf"), "PDF document"],
		[entry("a.md"), "Markdown text"],
		[entry("a.txt"), "File"],
	])("%o", (file, text) => {
		expect(typeText(file)).toBe(text);
	});
});

describe("countText", () => {
	const count = {
		bytes: 1500,
		files: 1,
		folders: 2,
		unreadable: 0,
		complete: true,
	};

	it("says size, files and folders", () => {
		expect(formatBytes(1500)).toBe("1.5 kB");
		expect(countText(count)).toBe("1.5 kB, 1 file, 2 folders");
		expect(countText({ ...count, files: 0, folders: 1 })).toBe(
			"1.5 kB, 0 files, 1 folder",
		);
		expect(countText({ ...count, files: 12_000 })).toContain(
			`${(12_000).toLocaleString()} files`,
		);
	});

	it('says "at least" when the count was cut, and what could not be read', () => {
		const text = countText({ ...count, unreadable: 3, complete: false });
		expect(text.startsWith("at least ")).toBe(true);
		expect(text.endsWith("; 3 could not be read")).toBe(true);
		expect(countText(count)).not.toContain("at least");
	});
});
