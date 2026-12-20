import type { ItemConfig } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { item } from "../test-fixtures";
import {
	changeCounts,
	changesLead,
	changesNotShown,
	confirmRows,
	initialDraft,
	inPlaceBlocker,
	inPlaceText,
	inPlaceWarning,
	stepProblem,
	whereWords,
} from "./model";

// What a restore of picked files says and allows, per kind: the words describe what the server does (files are moved into
// `.neo-before-restore-<date>` at the top of their volume or folder; the stack stops only when its backups stop it).

const stack = item({ kind: "stack", name: "immich" });
const neo = item({ id: "neo", kind: "neo", name: "neo", group: "neo" });
const folders = item({
	id: "fld-1",
	kind: "host-folders",
	name: "Photos",
	group: "this-host",
});

const stackConfig = (stop: boolean): ItemConfig => ({
	kind: "stack",
	stack: "immich",
	volumes: [
		{ name: "pgdata", enabled: true, nfs: false },
		{ name: "media", enabled: true, nfs: true },
	],
	projectDir: true,
	stopDuringBackup: stop,
	bindMounts: [],
});
const foldersConfig = (
	paths: string[],
	excludes: string[] = [],
): ItemConfig => ({ kind: "host-folders", paths, excludes });

const picked = (...paths: string[]) => ({ kind: "paths" as const, paths });

describe("in place for picked files", () => {
	it("neod is only restored as a copy", () => {
		expect(
			inPlaceBlocker(neo, undefined, picked("/neo-self/stacks/a")),
		).toMatch(/restored as a copy/);
	});

	it("a whole volume or the project folder is restored from What", () => {
		expect(
			inPlaceBlocker(stack, stackConfig(false), picked("/data/pgdata")),
		).toMatch(/picked whole/);
		expect(
			inPlaceBlocker(stack, stackConfig(false), picked("/data/_project")),
		).toMatch(/project folder is picked whole/i);
		expect(
			inPlaceBlocker(stack, stackConfig(false), picked("/data/pgdata/base/1")),
		).toBeNull();
	});

	it("files of a volume on the NAS are only restored as a copy", () => {
		expect(
			inPlaceBlocker(stack, stackConfig(false), picked("/data/media/a.mkv")),
		).toMatch(/on the NAS/);
	});

	it("a folder of a host item: the whole folder, a folder that left the item, a system folder, patterns", () => {
		const config = foldersConfig(["/srv/photos"]);
		expect(
			inPlaceBlocker(folders, config, picked("/host/srv/photos/2024/a.jpg")),
		).toBeNull();
		expect(inPlaceBlocker(folders, config, picked("/host/srv/photos"))).toMatch(
			/whole folder of the item/,
		);
		expect(
			inPlaceBlocker(folders, config, picked("/host/srv/other/a.jpg")),
		).toMatch(/no longer a folder of this item/);
		expect(
			inPlaceBlocker(
				folders,
				foldersConfig(["/etc"]),
				picked("/host/etc/hosts"),
			),
		).toMatch(/^\/etc: /);
		expect(
			inPlaceBlocker(
				folders,
				foldersConfig(["/srv/photos"], ["*.tmp"]),
				picked("/host/srv/photos/a.jpg"),
			),
		).toMatch(/exclude patterns/);
	});

	it("is not decided without the configuration (the server decides then)", () => {
		expect(
			inPlaceBlocker(folders, undefined, picked("/host/srv/a")),
		).toBeNull();
	});

	it("a blocked in-place choice stops the sheet at Where and at Confirm", () => {
		const draft = {
			...initialDraft(neo, { pointId: "p1", paths: ["/neo-self/stacks/a"] }),
			mode: "in-place" as const,
			confirm: "neo",
		};
		const block = inPlaceBlocker(neo, undefined, draft.what);
		const ctx = { blocker: null, overBlock: null, inPlaceBlock: block };
		expect(stepProblem("where", neo, draft, ctx)).toBe(block);
		expect(stepProblem("confirm", neo, draft, ctx)).toBe(block);
		expect(stepProblem("changes", neo, draft, ctx)).toBeNull();
	});
});

describe("the words for a restore of picked files in place", () => {
	const what = picked("/data/pgdata/base/1");

	it("a stack that stops during its backups stops for a few files too, and says so", () => {
		expect(inPlaceText(stack, what, stackConfig(true))).toMatch(
			/the whole stack stops for these few files/,
		);
		expect(
			inPlaceWarning(stack, "9 Dec", what, stackConfig(true)).text,
		).toMatch(/is stopped first/);
	});

	it("a stack that keeps running during its backups keeps running, and says so", () => {
		const text = inPlaceText(stack, what, stackConfig(false));
		expect(text).toMatch(/keeps running/);
		expect(text).not.toMatch(/is stopped first/);
	});

	it("names the hidden folder and where it lies, and that nothing is copied", () => {
		const text = inPlaceText(folders, picked("/host/srv/a"), undefined);
		expect(text).toContain(".neo-before-restore-<date>");
		expect(text).toMatch(/nothing is copied/);
		expect(text).toMatch(/top of the folder/);
	});

	it("the confirm rows and the where line match", () => {
		const draft = {
			...initialDraft(stack, { pointId: "p1", paths: what.paths }),
			mode: "in-place" as const,
		};
		const rows = confirmRows(stack, draft, "9 Dec", stackConfig(false));
		expect(rows.find(([k]) => k === "Old content")?.[1]).toMatch(
			/\.neo-before-restore-<date> at the top of the volume or project folder/,
		);
		expect(rows.find(([k]) => k === "The stack")?.[1]).toBe(
			"immich keeps running",
		);
		expect(whereWords(stack, draft, stackConfig(true))).toMatch(
			/immich is stopped, the picked files are replaced/,
		);
		expect(
			confirmRows(stack, draft, "9 Dec", stackConfig(true)).find(
				([k]) => k === "The stack",
			)?.[1],
		).toBe("immich is stopped for the restore and started again");
	});
});

describe("the Changes step texts", () => {
	const set = {
		new: 3,
		modified: 2,
		removed: 1,
		entries: [{ status: "new" as const, path: "/a" }],
		truncated: true,
	};

	it("counts, leaving out what a dry run cannot see", () => {
		expect(changeCounts(set)).toBe("3 new, 2 changed, 1 removed");
		expect(changeCounts({ ...set, removed: null })).toBe("3 new, 2 changed");
	});

	it("says how many are not listed", () => {
		expect(changesNotShown(set)).toBe(5);
		expect(
			changesNotShown({
				...set,
				entries: [],
				new: 0,
				modified: 0,
				removed: null,
			}),
		).toBe(0);
	});

	it("leads by where the restore goes", () => {
		const copy = initialDraft(stack, { pointId: "p1" });
		expect(changesLead(stack, copy)).toMatch(
			/nothing that exists now is changed/,
		);
		expect(changesLead(stack, { ...copy, mode: "in-place" })).toMatch(
			/goes back to how it was/,
		);
		expect(
			changesLead(stack, {
				...initialDraft(stack, { pointId: "p1", paths: ["/data/a/b"] }),
				mode: "in-place",
			}),
		).toMatch(/picked files are replaced/);
		expect(
			changesLead(
				item({ kind: "machine", name: "m", group: "machines" }),
				copy,
			),
		).toMatch(/restored whole/);
	});
});
