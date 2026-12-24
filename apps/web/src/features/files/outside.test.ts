import type { FilesHome, ManagedFolder } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { badgeFor, localQuestion, markFor, questionFor } from "./outside";

const managed = (
	path: string,
	users: ManagedFolder["users"],
	text = "What it is.",
): ManagedFolder => ({ path, kind: "apps", text, users });

const STACKS = managed("/srv/stacks/immich", [
	{ type: "stack", name: "immich" },
]);
const PHOTOS = managed(
	"/home/user/Pictures/iCloud",
	[{ type: "icloud", name: "iCloud" }],
	"iCloud Photos are copied here.",
);
const home = {
	home: "/home/user",
	areas: { apps: ["/srv/stacks"], neoShare: "/mnt/neo/nas/neod" },
	managed: [STACKS, PHOTOS],
} as unknown as FilesHome;

describe("badgeFor", () => {
	it.each([
		["/srv/stacks/immich", "App"],
		["/var/lib/neo", "System"],
		["/mnt/neo/nas/neod/box", "System"],
		["/home/user/docs", undefined],
		["/mnt/neo/media", undefined],
	])("%s is %s", (path, badge) => {
		expect(badgeFor(path, home)).toBe(badge);
	});

	it("says nothing about another server's files", () => {
		expect(badgeFor("/srv/stacks", { home: "/root" } as FilesHome)).toBe(
			undefined,
		);
	});
});

describe("markFor", () => {
	it("is the nearest managed folder the path is or lies in", () => {
		const inner = managed("/srv/stacks/immich/data", []);
		expect(markFor("/srv/stacks/immich/data/x", [STACKS, inner])).toBe(inner);
		expect(markFor("/srv/stacks", [STACKS])).toBeUndefined();
	});
});

describe("the question before a change", () => {
	it("is none for folders of your own", () => {
		expect(localQuestion(["/home/user/docs"], "delete", home)).toBeUndefined();
	});

	it("names the stack whose folder it is", () => {
		expect(localQuestion(["/srv/stacks/immich"], "rename", home)).toBe(
			"The stack “immich” uses this folder. After renaming it, the app may not find its data.",
		);
	});

	it("is asked for a folder that holds a managed one, and names that", () => {
		expect(localQuestion(["/home/user/Pictures"], "move", home)).toBe(
			"iCloud Photos is copied to a folder in here. Moving here does not change that. To move it, use Move… in the iCloud settings.",
		);
	});

	it("says part of the choice for several", () => {
		expect(
			localQuestion(["/home/user/docs", "/srv/stacks/immich"], "delete", home),
		).toMatch(/^The stack “immich” uses part of what you chose/);
	});

	const stack = (name: string, path: string, second?: true) => ({
		type: "stack" as const,
		name,
		path,
		...(second ? { second } : {}),
	});
	const takeout = {
		type: "takeout" as const,
		name: "Google Takeout",
		path: "/mnt/neo/media/Takeout",
	};

	it("says Immich reads the Takeout photos only when it uses that folder", () => {
		const ask = (immich: string) =>
			questionFor(["/mnt/neo/media"], "move", {
				uses: [takeout, stack("immich", immich)],
				kinds: ["yours"],
			});
		expect(ask("/mnt/neo/media/Takeout")).toMatch(/Immich reads the Google/);
		expect(ask("/mnt/neo/media")).toMatch(/Immich reads the Google/);
		expect(ask("/mnt/neo/media/library")).toMatch(
			/neod's Google Takeout import uses/,
		);
	});

	it("names a stack of the second computer as one", () => {
		expect(
			questionFor(["/mnt/neo/media"], "delete", {
				uses: [stack("far", "/mnt/neo/media", true)],
				kinds: ["yours"],
			}),
		).toMatch(/^The stack “far” on the second computer uses this folder\./);
	});

	it("tells this folder from one in it by where the path really lies", () => {
		expect(
			questionFor(["/home/user/apps/immich/data"], "delete", {
				uses: [stack("immich", "/srv/stacks/immich")],
				reals: ["/srv/stacks/immich/data"],
				kinds: ["apps"],
			}),
		).toMatch(/uses this folder/);
	});

	it("says that it could not check, alone or beside what it knows", () => {
		expect(
			questionFor(["/home/user/docs"], "delete", {
				uses: [],
				kinds: ["yours"],
				unchecked: true,
			}),
		).toBe(
			"neod could not check what uses this. If an app or a machine does, it may stop working after deleting it.",
		);
		expect(
			questionFor(["/srv/stacks/immich"], "delete", {
				uses: [stack("immich", "/srv/stacks/immich")],
				kinds: ["apps"],
				unchecked: true,
			}),
		).toMatch(/^The stack “immich” .* neod could not check what uses/);
	});

	it("says that a folder backup copies the folder, or one in it", () => {
		const copied = (path: string, name = "My files") => ({
			type: "backup" as const,
			name,
			path,
			copied: true as const,
		});
		const ask = (chosen: string[], ...uses: ReturnType<typeof copied>[]) =>
			questionFor(chosen, "rename", { uses, kinds: ["yours"] });
		expect(ask(["/home/user/docs"], copied("/home/user/docs"))).toBe(
			"This folder is backed up as “My files”. After renaming it, that backup fails until you change its folders.",
		);
		expect(ask(["/home/user/docs"], copied("/home/user/docs/letters"))).toMatch(
			/^“letters” in this folder is backed up as “My files”\./,
		);
		expect(
			ask(
				["/home/user/docs"],
				copied("/home/user/docs/a"),
				copied("/home/user/docs/b", "Work"),
			),
		).toBe(
			"Folders in this folder are backed up as “My files” and “Work”. After renaming it, those backups fail until you change their folders.",
		);
		// beside a folder that holds neod's backups, which is something else
		expect(
			ask(["/mnt/neo/nas"], copied("/mnt/neo/nas/a"), {
				...copied("/mnt/neo/nas/backups"),
				copied: undefined,
			} as never),
		).toMatch(/^neod's backups are here\..* “a” in this folder is backed up/);
	});

	it("warns about an app's or a system folder that nothing is known to use", () => {
		expect(
			questionFor(["/srv/x"], "delete", { uses: [], kinds: ["apps"] }),
		).toMatch(/app's folder/);
		expect(localQuestion(["/etc"], "delete", home)).toMatch(/system folder/);
	});
});

describe("questionFor names containers and machines", () => {
	const asked = (type: "container" | "machine", names: string[]) =>
		questionFor(["/srv/films"], "rename", {
			uses: names.map((name) => ({ type, name, path: "/srv/films" })),
			kinds: ["neod"],
		});

	it("a container that binds the folder", () => {
		expect(asked("container", ["plex"])).toBe(
			"The container “plex” uses this folder. After renaming it, it may not find its data.",
		);
		expect(asked("container", ["plex", "arr"])).toBe(
			"The containers “plex” and “arr” use this folder. After renaming it, they may not find their data.",
		);
	});

	it("a machine, whether a disk, an image or a shared folder", () => {
		expect(asked("machine", ["web"])).toBe(
			"The machine “web” uses this folder. After renaming it, it may not start.",
		);
		expect(asked("machine", ["web", "db"])).toBe(
			"The machines “web” and “db” use this folder. After renaming it, they may not start.",
		);
	});
});
