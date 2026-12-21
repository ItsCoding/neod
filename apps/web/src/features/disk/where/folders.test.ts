import { EMPTY_STORAGE_LAYOUT, type UsedFolder } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { folderName, groupByKind, sizeText, usersText } from "./folders";

const layout = {
	...EMPTY_STORAGE_LAYOUT,
	neoShare: "nas" as const,
	homeShare: "private" as const,
	labels: { nas: "neo", private: "Personal" },
	boxFolders: { local: "neo-host" },
};

const folder = (over: Partial<UsedFolder>): UsedFolder => ({
	path: "/opt/neo",
	kind: "neod",
	purpose: "neod's program files",
	users: [],
	backedUp: "no",
	sizeBytes: null,
	sizeAt: null,
	fixed: true,
	...over,
});

describe("folderName", () => {
	const shares = ["nas", "private", "movies"];
	const at = (path: string, kind: UsedFolder["kind"] = "neod") =>
		folderName(folder({ path, kind }), layout, shares);

	it("names a folder by its last part", () => {
		expect(at("/var/lib/neo")).toBe("neo");
		expect(at("/mnt/neo/nas/neo-host/backups")).toBe("backups");
		expect(at("/srv/stacks/kiwix/", "apps")).toBe("kiwix");
	});

	it("names the Home share's root by the display name of its share", () => {
		expect(at("/mnt/neo/private", "yours")).toBe("Personal");
		expect(at("/mnt/neo/movies", "yours")).toBe("movies");
	});

	it("does not take a stack folder named like a share for the share", () => {
		expect(at("/srv/stacks/private", "apps")).toBe("private");
	});
});

describe("usersText", () => {
	it("names each user with its type, and says so when nothing uses the folder", () => {
		expect(
			usersText([
				{ type: "stack", name: "kiwix", refs: [] },
				{ type: "backup", name: "vms", refs: [] },
			]),
		).toBe("Stack: kiwix, Backup: vms");
		expect(usersText([])).toBe("Nobody uses it directly");
	});
});

describe("sizeText", () => {
	it("says not scanned yet without a scan", () => {
		expect(sizeText(folder({ sizeBytes: null }))).toBe("Not scanned yet");
	});

	it("shows the size of the last scan", () => {
		expect(sizeText(folder({ sizeBytes: 2_000_000_000, sizeAt: 1 }))).toBe(
			"2 GB",
		);
	});
});

describe("groupByKind", () => {
	it("puts every folder under its kind, in the order of the rule", () => {
		const groups = groupByKind([
			folder({ path: "/a", kind: "neod" }),
			folder({ path: "/b", kind: "yours" }),
			folder({ path: "/c", kind: "apps" }),
			folder({ path: "/d", kind: "yours" }),
		]);
		expect(Object.keys(groups)).toEqual(["yours", "apps", "neod"]);
		expect(groups.yours.map((f) => f.path)).toEqual(["/b", "/d"]);
		expect(groups.apps.map((f) => f.path)).toEqual(["/c"]);
		expect(groups.neod.map((f) => f.path)).toEqual(["/a"]);
	});
});
