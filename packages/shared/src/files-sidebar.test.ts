import { describe, expect, test } from "vitest";
import {
	changeFavorites,
	FileFavoritesChange,
	FilePlace,
	folderKind,
	type ManagedFolder,
	usesOf,
} from "./files.js";

const areas = {
	apps: ["/srv/stacks", "/mnt/neo/nas/neo-host/docker"],
	neoShare: "/mnt/neo/nas",
};

describe("folderKind: yours, an app's, the system's", () => {
	test.each([
		["/home/user", "yours"],
		["/home/user/Documents/a", "yours"],
		["/home/user/.ssh", "yours"],
		["/home/user/.neo", "neod"],
		["/home/user/.neo/logs", "neod"],
		["/mnt/neo/private/x", "yours"],
		["/mnt/neo/movies", "yours"],
		["/media/neo/STICK/a", "yours"],
		["/srv/stacks", "apps"],
		["/srv/stacks/immich", "apps"],
		["/mnt/neo/nas/neo-host/docker/vaultwarden", "apps"],
		["/mnt/neo/nas", "neod"],
		["/mnt/neo/nas/neo-host/backups", "neod"],
		["/mnt/neo", "neod"],
		["/media/neo", "neod"],
		["/", "neod"],
		["/etc", "neod"],
		["/home/userx", "neod"],
		["/srv/stacksx", "neod"],
	])("%s is %s", (path, kind) => {
		expect(folderKind(path, "/home/user", areas)).toBe(kind);
	});

	test("a home of / (the mock host) keeps the apps apart", () => {
		expect(folderKind("/Documents", "/", areas)).toBe("yours");
		expect(folderKind("/srv/stacks/x", "/", areas)).toBe("apps");
	});
});

describe("usesOf: what uses a folder, above it or below it", () => {
	const managed: ManagedFolder[] = [
		{
			path: "/srv/stacks/immich",
			kind: "apps",
			text: "x",
			users: [{ type: "stack", name: "immich" }],
		},
		{
			path: "/home/user/iCloud Drive",
			kind: "yours",
			text: "x",
			users: [{ type: "icloud", name: "iCloud" }],
		},
	];
	const names = (path: string) =>
		usesOf(path, managed).map((u) => `${u.name}@${u.path}`);

	test("the folder itself and a folder inside it", () => {
		expect(names("/srv/stacks/immich")).toEqual(["immich@/srv/stacks/immich"]);
		expect(names("/srv/stacks/immich/db")).toEqual([
			"immich@/srv/stacks/immich",
		]);
	});

	test("a parent of a managed folder breaks it as well", () => {
		expect(names("/srv/stacks")).toEqual(["immich@/srv/stacks/immich"]);
		expect(names("/")).toHaveLength(2);
	});

	test("a sibling with the same start of its name is not used", () => {
		expect(names("/srv/stacks/immich-old")).toEqual([]);
		expect(names("/home/user/Documents")).toEqual([]);
	});
});

describe("FilePlace and favorites", () => {
	const place = {
		id: "share:movies",
		group: "locations",
		kind: "yours",
		label: "Movies",
		path: "/mnt/neo/movies",
		available: true,
		reason: null,
		as: "neo",
		detach: { kind: "share", name: "movies", connected: true },
	};

	test("a place", () => {
		expect(FilePlace.parse(place)).toEqual(place);
		expect(FilePlace.safeParse({ ...place, id: "Movies!" }).success).toBe(
			false,
		);
	});

	const fav = (i: number) => ({ path: `/f/${i}`, label: `f${i}` });
	const list = (n: number) => Array.from({ length: n }, (_, i) => fav(i));

	test("a change says what was done, for folders of this server only", () => {
		const ok = (change: unknown) =>
			FileFavoritesChange.safeParse(change).success;
		expect(ok({ op: "add", paths: ["/a"], before: null })).toBe(true);
		expect(ok({ op: "remove", path: "/a" })).toBe(true);
		expect(ok({ op: "step", path: "/a", by: -1 })).toBe(true);
		for (const change of [
			{ op: "add", paths: [], before: null },
			{ op: "add", paths: list(51).map((f) => f.path), before: null },
			{ op: "add", paths: ["a/b"], before: null },
			{ op: "add", paths: ["/a/../b"], before: null },
			{ op: "add", paths: ["/a"] },
			{ op: "remove", path: "/a", server: "x" },
			{ op: "step", path: "/a", by: 2 },
			{ op: "set", favorites: [] },
		])
			expect(ok(change)).toBe(false);
	});

	test("changeFavorites adds, moves before a folder, steps and removes, without touching its input", () => {
		const start = list(3);
		const paths = (change: Parameters<typeof changeFavorites>[1]) =>
			changeFavorites(start, change).map((f) => f.path);
		expect(paths({ op: "add", paths: ["/x/new"], before: "/f/1" })).toEqual([
			"/f/0",
			"/x/new",
			"/f/1",
			"/f/2",
		]);
		// there already: moved, not added twice; before a folder that is gone meanwhile: at the end
		expect(paths({ op: "add", paths: ["/f/0"], before: "/gone" })).toEqual([
			"/f/1",
			"/f/2",
			"/f/0",
		]);
		expect(paths({ op: "step", path: "/f/2", by: -1 })).toEqual([
			"/f/0",
			"/f/2",
			"/f/1",
		]);
		expect(paths({ op: "step", path: "/f/0", by: -1 })).toEqual([
			"/f/0",
			"/f/1",
			"/f/2",
		]);
		expect(paths({ op: "remove", path: "/f/1" })).toEqual(["/f/0", "/f/2"]);
		expect(start).toEqual(list(3));
		expect(
			changeFavorites(start, { op: "add", paths: ["/x/new"], before: null })[3],
		).toEqual({ path: "/x/new", label: "new" });
	});
});
