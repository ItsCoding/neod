import { describe, expect, test } from "vitest";
import {
	BrowseInput,
	ChangesInput,
	DownloadLinkInput,
	DownloadToken,
	MAX_BROWSE_ENTRIES,
} from "./backup-browse.js";
import { RestoreRequest } from "./backup-items.js";
import {
	isInside,
	MAX_SELECTION,
	pruneSelection,
	SnapshotPath,
	SnapshotSelection,
	SnapshotSelectionPath,
} from "./snapshot-paths.js";

describe("SnapshotPath", () => {
	const accepted = [
		"/",
		"/data",
		"/data/vol/a b/c.txt",
		"/host/home/user/Documents",
		"/data/vol/[x]*?.txt",
		"/data/vol/ünï/日本語",
		"/data/vol/-rf",
		"/data/vol/.hidden",
		"/data/vol/...",
		`/${"a".repeat(200)}`,
	];
	const refused: [string, string][] = [
		["relative", "data/vol"],
		["empty", ""],
		["dot dot segment", "/data/../etc"],
		["dot dot at the end", "/data/.."],
		["dot segment", "/data/./x"],
		["double slash", "/data//x"],
		["trailing slash", "/data/"],
		["NUL", "/data/a\0b"],
		["newline", "/data/a\nb"],
		["carriage return", "/data/a\rb"],
		["tab", "/data/a\tb"],
		["DEL", "/data/a\x7fb"],
		["a C1 control", "/data/a\u0085b"],
		["line separator", "/data/a b"],
		["paragraph separator", "/data/a b"],
		["longer than 4096", `/${"a".repeat(4096)}`],
		["option-like start", "-r"],
	];

	test.each(accepted)("accepts %s", (path) => {
		expect(SnapshotPath.safeParse(path).success).toBe(true);
	});
	test.each(refused)("refuses %s", (_name, path) => {
		expect(SnapshotPath.safeParse(path).success).toBe(false);
	});
	test("a selection is never the top of the backup", () => {
		expect(SnapshotSelectionPath.safeParse("/").success).toBe(false);
		expect(SnapshotSelectionPath.safeParse("/data").success).toBe(true);
	});
});

describe("selections", () => {
	test("isInside is a path boundary, not a string prefix", () => {
		expect(isInside("/data/a", "/data")).toBe(true);
		expect(isInside("/data", "/data")).toBe(true);
		expect(isInside("/database", "/data")).toBe(false);
		expect(isInside("/anything", "/")).toBe(true);
	});
	test("a path inside another and a repeat are dropped, the order stays", () => {
		expect(
			pruneSelection(["/d/a/b", "/d/c", "/d/a", "/d/c", "/e", "/d/ab"]),
		).toEqual(["/d/c", "/d/a", "/e", "/d/ab"]);
	});
	test("the schema prunes and refuses an empty or oversized list", () => {
		expect(SnapshotSelection.parse(["/d/a", "/d/a/x"])).toEqual(["/d/a"]);
		expect(SnapshotSelection.safeParse([]).success).toBe(false);
		const many = Array.from({ length: MAX_SELECTION + 1 }, (_, i) => `/d/${i}`);
		expect(SnapshotSelection.safeParse(many).success).toBe(false);
		expect(SnapshotSelection.safeParse(["/d/a/../b"]).success).toBe(false);
	});
});

describe("the procedure inputs", () => {
	const ok = { id: "stack-abc", pointId: "a".repeat(64) };
	test("browse takes one path and never an extra key", () => {
		expect(BrowseInput.safeParse({ ...ok, path: "/data" }).success).toBe(true);
		expect(BrowseInput.safeParse({ ...ok, path: "/data/../x" }).success).toBe(
			false,
		);
		expect(
			BrowseInput.safeParse({ ...ok, path: "/", snapshot: "other" }).success,
		).toBe(false);
	});
	test("a download link takes 1 to 100 picked paths", () => {
		expect(
			DownloadLinkInput.safeParse({ ...ok, paths: ["/data/a"] }).success,
		).toBe(true);
		expect(DownloadLinkInput.safeParse({ ...ok, paths: [] }).success).toBe(
			false,
		);
		expect(DownloadLinkInput.safeParse({ ...ok, paths: ["/"] }).success).toBe(
			false,
		);
		expect(
			DownloadLinkInput.safeParse({
				...ok,
				paths: Array.from({ length: 101 }, (_, i) => `/d/${i}`),
			}).success,
		).toBe(false);
	});
	test("changes may be limited to picked paths", () => {
		expect(ChangesInput.safeParse(ok).success).toBe(true);
		expect(ChangesInput.safeParse({ ...ok, paths: ["/data/a"] }).success).toBe(
			true,
		);
		expect(ChangesInput.safeParse({ ...ok, paths: ["x"] }).success).toBe(false);
	});
	test("a restore of paths carries the same rules", () => {
		const base = {
			itemId: "stack-abc",
			pointId: "a".repeat(64),
			where: "copy" as const,
		};
		const good = RestoreRequest.safeParse({
			...base,
			what: { kind: "paths", paths: ["/data/v/a", "/data/v/a/b"] },
		});
		expect(good.success).toBe(true);
		if (good.success && good.data.what.kind === "paths")
			expect(good.data.what.paths).toEqual(["/data/v/a"]);
		for (const bad of ["/data/v/..", "data/v", "/data/v/a\nb", "/"])
			expect(
				RestoreRequest.safeParse({
					...base,
					what: { kind: "paths", paths: [bad] },
				}).success,
			).toBe(false);
	});
	test("a token is 32 bytes of hex; the listing cap is 2000", () => {
		expect(DownloadToken.safeParse("a".repeat(64)).success).toBe(true);
		expect(DownloadToken.safeParse("a".repeat(63)).success).toBe(false);
		expect(DownloadToken.safeParse(`${"a".repeat(63)}G`).success).toBe(false);
		expect(MAX_BROWSE_ENTRIES).toBe(2000);
	});
});
