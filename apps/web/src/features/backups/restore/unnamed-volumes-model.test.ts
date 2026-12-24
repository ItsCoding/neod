import type { ItemConfig, RestorePointView } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { includedLines } from "../shell/dialogs";
import { item } from "../test-fixtures";
import {
	changePathLabel,
	copyText,
	initialDraft,
	inPlaceBlocker,
	whatOptions,
	whatWords,
	whereWords,
} from "./model";

// What a restore says about a stack's volumes that have no name of their own: by service and path, never the random name.

const stack = item({ kind: "stack", name: "immich" });
const NOW = "a".repeat(64);
const GONE = "b".repeat(64);
const config: ItemConfig = {
	kind: "stack",
	stack: "immich",
	volumes: [
		{ name: "pgdata", enabled: true, nfs: false },
		{
			name: NOW,
			enabled: true,
			nfs: false,
			mount: { service: "web", path: "/data" },
			label: "web · /data",
		},
		{
			name: GONE,
			enabled: true,
			nfs: false,
			mount: { service: "worker", path: "/cache" },
			label: "worker · /cache",
			gone: true,
		},
	],
	projectDir: true,
	stopDuringBackup: false,
	bindMounts: [],
};
const RANDOM = /[0-9a-f]{64}/;
const volume = (name: string) => ({ kind: "volume" as const, name });

describe("unnamed volumes in the restore sheet", () => {
	it("are choices called by service and path", () => {
		const options = whatOptions(stack, config, []);
		expect(options.map((o) => o.title)).toEqual([
			"The whole stack",
			"Volume pgdata",
			"Volume web · /data",
			"Volume worker · /cache",
			"The project folder",
		]);
		expect(options[2]?.desc).toBe("Only this volume.");
		expect(options[3]?.desc).toBe(
			"Only this volume. The app has none at this path now: it can only be restored as a copy.",
		);
		expect(options.map((o) => `${o.title} ${o.desc}`).join(" ")).not.toMatch(
			RANDOM,
		);
	});

	it("are never called by their random name in the words of a restore", () => {
		expect(whatWords(stack, volume(NOW), config)).toBe("Volume web · /data");
		// a volume only an older backup names
		expect(whatWords(stack, volume("c".repeat(64)), config)).toBe(
			"An unnamed volume",
		);
		const copy = copyText(stack, volume(NOW));
		expect(copy).toContain("named after the service and the path");
		expect(copy).not.toMatch(RANDOM);
		const draft = { ...initialDraft(stack), what: volume(NOW) };
		expect(whereWords(stack, draft, config)).toBe(
			"A new volume, named after the service and the path, ending in -restored-<date>",
		);
		// a named one reads as before
		expect(
			whereWords(stack, { ...draft, what: volume("pgdata") }, config),
		).toBe("A new volume, pgdata-restored-<date>");
	});

	it("are listed by place in what a backup takes in, without one the app no longer has", () => {
		expect(includedLines(config)).toEqual([
			"Volume pgdata",
			"Volume web · /data",
			"Project folder",
		]);
	});

	it("offer no restore in place where the app has no volume now", () => {
		expect(inPlaceBlocker(stack, config, volume(GONE))).toBe(
			"worker has no volume at /cache now, so this one can only be restored as a copy.",
		);
		expect(inPlaceBlocker(stack, config, volume(NOW))).toBeNull();
	});

	it("shows a path inside one by its place", () => {
		const held = "d".repeat(64);
		const point = {
			unnamed: [{ name: held, label: "web · /data" }],
		} as RestorePointView;
		expect(changePathLabel(stack, `/data/${held}/notes.txt`, [point])).toBe(
			"web · /data/notes.txt",
		);
		expect(changePathLabel(stack, `/data/${NOW}/a`)).toBe("unnamed volume/a");
		expect(changePathLabel(stack, "/data/pgdata/a")).toBe("/data/pgdata/a");
		expect(
			whatOptions(stack, config, [`/data/${held}/notes.txt`], point).at(-1)
				?.desc,
		).toBe("1 file or folder picked: web · /data/notes.txt");
	});

	it("picked files of one are named by its place, as the backup says it", () => {
		const held = "d".repeat(64);
		const point = {
			unnamed: [{ name: held, label: "web · /data" }],
		} as RestorePointView;
		expect(
			inPlaceBlocker(
				stack,
				config,
				{ kind: "paths", paths: [`/data/${held}`] },
				point,
			),
		).toBe(
			"The volume web · /data is picked whole. Restore it from What, or pick what is inside it.",
		);
	});
});
