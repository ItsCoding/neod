import type { FileEntry } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	ancestorsOf,
	baseName,
	breadcrumbsOf,
	downloadUrl,
	eolOf,
	formatMode,
	formatSize,
	fromEditorText,
	hasControlChars,
	isWithin,
	joinPath,
	nameProblem,
	parentOf,
	previewUrl,
	resolveTyped,
	shellQuote,
	sortEntries,
	toEditorText,
} from "./paths";

const entry = (name: string, patch: Partial<FileEntry> = {}): FileEntry => ({
	name,
	type: "file",
	size: 0,
	mtime: 0,
	mode: 0o644,
	link: null,
	...patch,
});

describe("paths", () => {
	it("parent, base name and join", () => {
		expect(parentOf("/a/b")).toBe("/a");
		expect(parentOf("/a")).toBe("/");
		expect(parentOf("/")).toBe("/");
		expect(baseName("/a/b.txt")).toBe("b.txt");
		expect(baseName("/")).toBe("/");
		expect(joinPath("/", "a")).toBe("/a");
		expect(joinPath("/a", "b c")).toBe("/a/b c");
	});

	it("ancestors and breadcrumbs", () => {
		expect(ancestorsOf("/")).toEqual(["/"]);
		expect(ancestorsOf("/a/b")).toEqual(["/", "/a", "/a/b"]);
		expect(breadcrumbsOf("/home/user")).toEqual([
			{ name: "/", path: "/" },
			{ name: "home", path: "/home" },
			{ name: "user", path: "/home/user" },
		]);
	});

	it("breadcrumbs with a root start at the root, under its label", () => {
		expect(breadcrumbsOf("/srv/stacks/web/app", "/srv/stacks/web")).toEqual([
			{ name: "web", path: "/srv/stacks/web" },
			{ name: "app", path: "/srv/stacks/web/app" },
		]);
		expect(
			breadcrumbsOf("/srv/stacks/web", "/srv/stacks/web", "my stack"),
		).toEqual([{ name: "my stack", path: "/srv/stacks/web" }]);
		// A path outside the root has no root to start at: the full list.
		expect(breadcrumbsOf("/home/a", "/srv/stacks/web")).toHaveLength(3);
		expect(isWithin("/srv/stacks/web2", "/srv/stacks/web")).toBe(false);
		expect(isWithin("/srv/stacks/web/x", "/srv/stacks/web")).toBe(true);
	});

	it("a typed path is resolved against the folder and the home folder", () => {
		expect(resolveTyped("/etc", "/home/a", "/home/a")).toBe("/etc");
		expect(resolveTyped("docs", "/home/a", "/home/a")).toBe("/home/a/docs");
		expect(resolveTyped("../b", "/home/a", "/home/a")).toBe("/home/b");
		expect(resolveTyped("~", "/home/a", "/home/a")).toBe("/home/a");
		expect(resolveTyped("~/x/./y//z", "/", "/home/a")).toBe("/home/a/x/y/z");
		expect(resolveTyped("../../../..", "/a", "/")).toBe("/");
		expect(resolveTyped("   ", "/", "/")).toBeNull();
		expect(resolveTyped("/a\nb", "/", "/")).toBeNull();
	});

	it("names", () => {
		expect(nameProblem("report.txt")).toBeNull();
		expect(nameProblem("ünï cödé 🙂")).toBeNull();
		for (const bad of ["", ".", "..", "a/b", "a\nb", "a\0b", "x".repeat(256)]) {
			expect(nameProblem(bad), JSON.stringify(bad)).not.toBeNull();
		}
		expect(nameProblem("é".repeat(127))).toBeNull();
		expect(nameProblem("é".repeat(128))).not.toBeNull();
	});

	it("quotes a path for a shell", () => {
		expect(shellQuote("/home/a/my docs")).toBe("'/home/a/my docs'");
		expect(shellQuote("/tmp/it's $(x) `y`")).toBe("'/tmp/it'\\''s $(x) `y`'");
	});

	it("sees the control characters a pty would act on (quoting does not neutralise them)", () => {
		expect(hasControlChars("/home/a/my docs")).toBe(false);
		expect(hasControlChars("/srv/é/日本")).toBe(false);
		expect(hasControlChars("/srv/a\nb")).toBe(true);
		expect(hasControlChars("/srv/a\rb")).toBe(true);
		expect(hasControlChars("/srv/a\u001b[31mb")).toBe(true);
		expect(hasControlChars("/srv/a\u0003b")).toBe(true);
		expect(hasControlChars("/srv/a\u0015b")).toBe(true);
		expect(hasControlChars("/srv/a\u007fb")).toBe(true);
		expect(hasControlChars("/srv/a b")).toBe(true);
	});

	it("sizes and modes", () => {
		expect(formatSize(0)).toBe("0 B");
		expect(formatSize(999)).toBe("999 B");
		expect(formatSize(1500)).toBe("1.5 kB");
		expect(formatSize(5e9)).toBe("5 GB");
		expect(formatMode(0o755)).toBe("rwxr-xr-x");
		expect(formatMode(0o640)).toBe("rw-r-----");
		expect(formatMode(0)).toBe("---------");
	});

	it("sorts folders first, then by name as a person reads it", () => {
		const list = [
			entry("b10.txt"),
			entry("b2.txt"),
			entry("Zeta", { type: "dir" }),
			entry("alpha", { type: "dir" }),
			entry("link", {
				type: "symlink",
				link: { target: "alpha", kind: "dir" },
			}),
		];
		expect(sortEntries(list, "name", "asc").map((e) => e.name)).toEqual([
			"alpha",
			"link",
			"Zeta",
			"b2.txt",
			"b10.txt",
		]);
		expect(sortEntries(list, "name", "desc").map((e) => e.name)).toEqual([
			"Zeta",
			"link",
			"alpha",
			"b10.txt",
			"b2.txt",
		]);
		const sizes = [
			entry("a", { size: 5 }),
			entry("b", { size: 1 }),
			entry("d", { type: "dir", size: 4096 }),
		];
		expect(sortEntries(sizes, "size", "asc").map((e) => e.name)).toEqual([
			"d",
			"b",
			"a",
		]);
	});

	it("keeps the line endings of a file through the editor", () => {
		expect(eolOf("a\nb\n")).toBe("\n");
		expect(eolOf("a\r\nb\r\n")).toBe("\r\n");
		expect(eolOf("a\r\nb\nc\nd\n")).toBe("\n");
		const crlf = "one\r\ntwo\r\n";
		expect(fromEditorText(toEditorText(crlf), eolOf(crlf))).toBe(crlf);
		expect(fromEditorText("a\nb", "\n")).toBe("a\nb");
	});

	it("download links encode the path", () => {
		expect(downloadUrl("/a b/c&d.txt")).toBe(
			"/api/files/download?path=%2Fa%20b%2Fc%26d.txt",
		);
	});
});

describe("download links of a machine's session", () => {
	it("add the session, and nothing else about the machine", () => {
		expect(downloadUrl("/a b", { session: "abcde12345" })).toBe(
			"/api/files/download?path=%2Fa%20b&session=abcde12345",
		);
		expect(downloadUrl("/a", {})).toBe("/api/files/download?path=%2Fa");
	});
});

describe("addresses of a saved server's files", () => {
	it("name the server, for a download and a preview", () => {
		expect(downloadUrl("/a b", { server: "srv-00000001" })).toBe(
			"/api/files/download?path=%2Fa%20b&server=srv-00000001",
		);
		expect(previewUrl("/a", { server: "srv-00000001" })).toBe(
			"/api/files/preview?path=%2Fa&server=srv-00000001",
		);
	});
});
