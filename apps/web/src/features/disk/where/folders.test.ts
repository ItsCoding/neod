import { EMPTY_STORAGE_LAYOUT, type UsedFolder } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { folderName, groupByKind, sizeText, usersText } from "./folders";

const layout = {
	...EMPTY_STORAGE_LAYOUT,
	neoShare: "nas" as const,
	homeShare: "private" as const,
	labels: { nas: "neo", private: "Personal" },
	boxFolders: { local: "nuc" },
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
	it("shows a share folder with the display name of its share", () => {
		expect(folderName("/mnt/neo/nas/nuc/backups", layout)).toBe(
			"neo/nuc/backups",
		);
		expect(folderName("/mnt/neo/private", layout)).toBe("Personal");
	});

	it("names any other folder by its last part", () => {
		expect(folderName("/var/lib/neo", layout)).toBe("neo");
		expect(folderName("/srv/stacks/kiwix/", layout)).toBe("kiwix");
		expect(folderName("/mnt/neo/movies/films", layout)).toBe("movies/films");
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
