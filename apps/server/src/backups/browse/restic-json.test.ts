import { MAX_BROWSE_ENTRIES, MAX_CHANGE_ENTRIES } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	DiffParser,
	DryRunParser,
	folderListing,
	parseDiff,
	parseDryRun,
	parseLsNodes,
	resticPattern,
} from "./restic-json.js";

const node = (
	path: string,
	type: string,
	extra: Record<string, unknown> = {},
) =>
	JSON.stringify({
		name: path.slice(path.lastIndexOf("/") + 1),
		type,
		path,
		size: 12,
		mtime: "2026-12-01T10:00:00Z",
		struct_type: "node",
		message_type: "node",
		...extra,
	});
const head = JSON.stringify({
	message_type: "snapshot",
	struct_type: "snapshot",
});

describe("resticPattern", () => {
	test.each([
		["/data/a.txt", "/data/a.txt"],
		["/data/[x]*?.txt", "/data/\\[x]\\*\\?.txt"],
		["/data/back\\slash", "/data/back\\\\slash"],
		["/data/ü ñ 日本", "/data/ü ñ 日本"],
	])("%s", (path, wanted) => {
		expect(resticPattern(path)).toBe(wanted);
	});
});

describe("listing one folder", () => {
	const lines = [
		head,
		node("/data/vol", "dir"),
		node("/data/vol/b.txt", "file", { size: 5 }),
		node("/data/vol/Zdir", "dir"),
		node("/data/vol/a.txt", "file"),
		node("/data/vol/link", "symlink"),
		node("/data/vol/sock", "socket"),
		node("/data/vol/Zdir/inner.txt", "file"),
		"not json",
		"{broken",
		JSON.stringify({ message_type: "status" }),
	];

	test("the children only, folders first, then by name", () => {
		const out = folderListing(parseLsNodes(lines), "/data/vol");
		expect(out.entries.map((e) => [e.name, e.type])).toEqual([
			["Zdir", "dir"],
			["a.txt", "file"],
			["b.txt", "file"],
			["link", "symlink"],
			["sock", "other"],
		]);
		expect(out.truncated).toBe(false);
		expect(out.entries.find((e) => e.name === "b.txt")).toMatchObject({
			size: 5,
			mtime: Date.parse("2026-12-01T10:00:00Z"),
		});
		// a folder carries no size
		expect(out.entries[0]?.size).toBe(12 * 0);
	});

	test("the top of the snapshot", () => {
		const out = folderListing(
			parseLsNodes([head, node("/data", "dir"), node("/x", "file")]),
			"/",
		);
		expect(out.entries.map((e) => e.path)).toEqual(["/data", "/x"]);
	});

	test("numbers in names sort naturally", () => {
		const names = ["f10", "f2", "f1"].map((n) => node(`/d/${n}`, "file"));
		const out = folderListing(parseLsNodes(names), "/d");
		expect(out.entries.map((e) => e.name)).toEqual(["f1", "f2", "f10"]);
	});

	test("more than 2000 entries are cut and say so", () => {
		const many = Array.from({ length: MAX_BROWSE_ENTRIES + 5 }, (_, i) =>
			node(`/d/f${String(i).padStart(5, "0")}`, "file"),
		);
		const out = folderListing(parseLsNodes(many), "/d");
		expect(out.entries).toHaveLength(MAX_BROWSE_ENTRIES);
		expect(out.truncated).toBe(true);
	});

	test("a listing the caller cut short is truncated too", () => {
		expect(
			folderListing(parseLsNodes([node("/d/a", "file")]), "/d", true).truncated,
		).toBe(true);
	});

	test("a node with a missing name or path is dropped", () => {
		const out = parseLsNodes([
			JSON.stringify({ struct_type: "node", path: "/x" }),
			JSON.stringify({ struct_type: "node", name: "x" }),
			JSON.stringify({ struct_type: "node", name: "", path: "/" }),
		]);
		expect(out).toEqual([]);
	});
});

const change = (path: string, modifier: string) =>
	JSON.stringify({ message_type: "change", path, modifier });

describe("diff", () => {
	test("counts new, modified and removed files; folders only mirror them", () => {
		const out = parseDiff([
			change("/data/dir/", "U"),
			change("/data/dir/new.txt", "+"),
			change("/data/dir/old.txt", "-"),
			change("/data/dir/changed.txt", "M"),
			change("/data/dir/meta.txt", "U"),
			change("/data/dir/type", "T"),
			change("/data/newdir/", "+"),
			change("/data/newdir/x", "+"),
			JSON.stringify({ message_type: "statistics", changed_files: 5 }),
		]);
		expect(out).toMatchObject({ new: 2, modified: 3, removed: 1 });
		expect(out.entries.map((e) => `${e.status}:${e.path}`)).toEqual([
			"new:/data/dir/new.txt",
			"removed:/data/dir/old.txt",
			"modified:/data/dir/changed.txt",
			"modified:/data/dir/meta.txt",
			"modified:/data/dir/type",
			"new:/data/newdir/x",
		]);
		expect(out.truncated).toBe(false);
	});

	test("the list is capped at 500, the totals are not", () => {
		const lines = Array.from({ length: MAX_CHANGE_ENTRIES + 40 }, (_, i) =>
			change(`/d/f${i}`, i % 2 === 0 ? "+" : "-"),
		);
		const out = parseDiff(lines);
		expect(out.entries).toHaveLength(MAX_CHANGE_ENTRIES);
		expect(out.truncated).toBe(true);
		expect((out.new ?? 0) + (out.removed ?? 0)).toBe(MAX_CHANGE_ENTRIES + 40);
	});

	test("a diff of more than 20,000 lines is counted to its end", () => {
		const parser = new DiffParser();
		for (let i = 0; i < 25_000; i += 1) parser.feed(change(`/d/dir${i}/`, "U"));
		for (let i = 0; i < 30; i += 1) parser.feed(change(`/d/dir0/f${i}`, "M"));
		parser.feed(
			JSON.stringify({ message_type: "statistics", changed_files: 30 }),
		);
		const out = parser.result();
		expect(out.modified).toBe(30);
		expect(out.truncated).toBe(false);
	});

	test("a path the caller withholds is neither counted nor listed", () => {
		const out = parseDiff(
			[
				change("/neo-self/stack-files/generated/a/secrets.env", "M"),
				change("/neo-self/notes-files/n.md", "M"),
			],
			[],
			(p) => p.startsWith("/neo-self/stack-files"),
		);
		expect(out.modified).toBe(1);
		expect(out.entries.map((e) => e.path)).toEqual([
			"/neo-self/notes-files/n.md",
		]);
	});

	test("only what lies below the picked paths", () => {
		const out = parseDiff(
			[
				change("/d/a/x", "M"),
				change("/d/ab/y", "M"),
				change("/d/a", "+"),
				change("/d/b/z", "-"),
			],
			["/d/a"],
		);
		expect(out.entries.map((e) => e.path)).toEqual(["/d/a/x", "/d/a"]);
	});
});

describe("dry run of a backup over the live data", () => {
	const status = (
		item: string,
		action: string,
		extra: Record<string, unknown> = {},
	) =>
		JSON.stringify({
			message_type: "verbose_status",
			action,
			item,
			data_size: 10,
			data_blobs: 1,
			metadata_size: 0,
			tree_blobs: 0,
			...extra,
		});

	test("new and modified files, folders left out, removed unknown", () => {
		const out = parseDryRun([
			status("/host/srv", "modified", { metadata_size: 300, tree_blobs: 1 }),
			status("/host/srv/a.txt", "new"),
			status("/host/srv/b.txt", "modified"),
			status("/host/srv/unchanged.txt", "unchanged"),
			JSON.stringify({
				message_type: "summary",
				files_new: 1,
				files_changed: 1,
				dry_run: true,
			}),
		]);
		expect(out).toMatchObject({ new: 1, modified: 1, removed: null });
		expect(out.entries.map((e) => e.path)).toEqual([
			"/host/srv/a.txt",
			"/host/srv/b.txt",
		]);
	});

	test("the summary corrects the totals of a cut list", () => {
		const lines = Array.from({ length: MAX_CHANGE_ENTRIES + 10 }, (_, i) =>
			status(`/host/srv/f${i}`, "new"),
		);
		const out = parseDryRun([
			...lines,
			JSON.stringify({
				message_type: "summary",
				files_new: MAX_CHANGE_ENTRIES + 10,
				files_changed: 0,
			}),
		]);
		expect(out.entries).toHaveLength(MAX_CHANGE_ENTRIES);
		expect(out.new).toBe(MAX_CHANGE_ENTRIES + 10);
		expect(out.truncated).toBe(true);
	});

	test("more than 20,000 unchanged lines before the changes and the summary: nothing is lost", () => {
		const parser = new DryRunParser();
		// restic -v prints a line for every file, the unchanged ones too; only the last lines hold the changes and the summary
		for (let i = 0; i < 25_000; i += 1)
			parser.feed(status(`/host/srv/same${i}`, "unchanged"));
		for (let i = 0; i < 40; i += 1)
			parser.feed(status(`/host/srv/late${i}`, "modified"));
		parser.feed(
			JSON.stringify({
				message_type: "summary",
				files_new: 3,
				files_changed: 40,
			}),
		);
		parser.feed(status("/host/srv/brand-new", "new"));
		const out = parser.result();
		expect(out.modified).toBe(40);
		expect(out.new).toBe(3);
		expect(out.entries).toHaveLength(41);
		expect(out.truncated).toBe(true);
		expect(parser.sawSummary).toBe(true);
	});

	test("a run that printed no summary is not exact: the totals say 'at least'", () => {
		const out = parseDryRun([status("/host/srv/a.txt", "new")]);
		expect(out.new).toBe(1);
		expect(out.truncated).toBe(true);
	});

	test("a line of a changed file that cannot be read is counted as lost, not as nothing", () => {
		const parser = new DryRunParser();
		parser.feed(
			`{"message_type":"verbose_status","action":"new","item":"/host/${"a".repeat(30)}`,
		);
		parser.feed(
			JSON.stringify({
				message_type: "summary",
				files_new: 1,
				files_changed: 0,
			}),
		);
		const out = parser.result();
		// the summary knows the file; the list could not name it
		expect(out.new).toBe(1);
		expect(out.truncated).toBe(true);
	});

	test("nothing changed is an empty set", () => {
		const out = parseDryRun([
			JSON.stringify({
				message_type: "summary",
				files_new: 0,
				files_changed: 0,
			}),
		]);
		expect(out).toEqual({
			new: 0,
			modified: 0,
			removed: null,
			entries: [],
			truncated: false,
		});
	});
});
