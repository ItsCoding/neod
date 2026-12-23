import { describe, expect, test } from "vitest";
import {
	FileFavoritesInput,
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

	test("at most 50, each folder once", () => {
		const ok = (favorites: unknown, removed: unknown = []) =>
			FileFavoritesInput.safeParse({ favorites, removed }).success;
		expect(ok(list(50))).toBe(true);
		expect(ok(list(51))).toBe(false);
		expect(ok([fav(1), fav(1)])).toBe(false);
		expect(ok([], ["/f/1"])).toBe(true);
		expect(ok([], ["relative"])).toBe(false);
		// what was taken out is always said, also when that is nothing
		expect(FileFavoritesInput.safeParse({ favorites: [] }).success).toBe(false);
	});

	test("only folders of this server: unknown keys and relative paths are refused", () => {
		for (const input of [
			{ favorites: [], server: "x" },
			{ favorites: [], removed: [], server: "x" },
			{ favorites: [{ ...fav(1), server: "x" }] },
			{ favorites: [{ path: "a/b", label: "b" }] },
			{ favorites: [{ path: "/a/../b", label: "b" }] },
			{ favorites: [{ path: "/a", label: "" }] },
			{ favorites: [{ path: "/a", label: "x".repeat(61) }] },
		])
			expect(
				FileFavoritesInput.safeParse({ removed: [], ...input }).success,
			).toBe(false);
	});
});
