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

	it("warns about an app's or a system folder that nothing is known to use", () => {
		expect(
			questionFor(["/srv/x"], "delete", { uses: [], kinds: ["apps"] }),
		).toMatch(/app's folder/);
		expect(localQuestion(["/etc"], "delete", home)).toMatch(/system folder/);
	});
});
