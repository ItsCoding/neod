import type { ItemConfig, RestorePointView } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { includedLines } from "../shell/dialogs";
import { item } from "../test-fixtures";
import {
	changePathLabel,
	confirmRows,
	copyText,
	initialDraft,
	inPlaceBlocker,
	whatOptions,
	whatWords,
	whereWords,
} from "./model";

// What a restore says about a stack's volumes that have no name of their own: by service and path, never the random name.
// Which of them there are to restore is what the chosen backup holds, not what the app has today.

const stack = item({ kind: "stack", name: "immich" });
const NOW = "a".repeat(64);
const GONE = "b".repeat(64);
const HELD = "d".repeat(64);
const HELD_GONE = "e".repeat(64);
const mounted = (name: string, service: string, path: string, more = {}) => ({
	name,
	enabled: true,
	nfs: false,
	mount: { service, path },
	label: `${service} · ${path}`,
	...more,
});
const config: ItemConfig = {
	kind: "stack",
	stack: "immich",
	volumes: [
		{ name: "pgdata", enabled: true, nfs: false },
		mounted(NOW, "web", "/data"),
		mounted(GONE, "worker", "/cache", { gone: true }),
	],
	projectDir: true,
	stopDuringBackup: false,
	bindMounts: [],
};
const held = (name: string, service: string, path: string) => ({
	name,
	service,
	path,
	label: `${service} · ${path}`,
});
const point = (unnamed?: ReturnType<typeof held>[]) =>
	({ pointId: "p1", ...(unnamed ? { unnamed } : {}) }) as RestorePointView;
/** A backup that holds the volume of web, under the name it had then, and one of a service that has none now. */
const taken = point([
	held(HELD, "web", "/data"),
	held(HELD_GONE, "worker", "/cache"),
]);
const RANDOM = /[0-9a-f]{64}/;
const volume = (name: string) => ({ kind: "volume" as const, name });
const titles = (at?: RestorePointView, cfg: ItemConfig = config) =>
	whatOptions(stack, cfg, [], at).map((o) => o.title);
const words = (at?: RestorePointView) =>
	whatOptions(stack, config, [], at)
		.map((o) => `${o.title} ${o.desc}`)
		.join(" ");

describe("unnamed volumes in the restore sheet", () => {
	it("are the ones the chosen backup holds, by service and path", () => {
		expect(titles(taken)).toEqual([
			"The whole stack",
			"Volume pgdata",
			"Volume web · /data",
			"Volume worker · /cache",
			"The project folder",
		]);
		const options = whatOptions(stack, config, [], taken);
		expect(options[0]?.desc).toBe("3 volumes and the project folder.");
		expect(options[2]?.what).toEqual(volume(HELD));
		expect(options[2]?.desc).toBe("Only this volume.");
		expect(options[3]?.desc).toBe(
			"Only this volume. The app has none at this path now: it can only be restored as a copy.",
		);
		expect(words(taken)).not.toMatch(RANDOM);
	});

	it("an older backup offers none, counts none and says what it lacks", () => {
		expect(titles(point())).toEqual([
			"The whole stack",
			"Volume pgdata",
			"The project folder",
		]);
		expect(whatOptions(stack, config, [], point())[0]?.desc).toBe(
			"1 volume and the project folder. Not in this backup: web · /data.",
		);
		// no backup chosen yet: nothing is claimed either way
		expect(whatOptions(stack, config)[0]?.desc).toBe(
			"1 volume and the project folder.",
		);
	});

	it("are offered when the app has no such place any more", () => {
		const bare: ItemConfig = { ...config, volumes: [] };
		expect(titles(taken, bare)).toContain("Volume web · /data");
		expect(inPlaceBlocker(stack, bare, volume(HELD), taken)).toBe(
			"web has no unnamed volume at /data now, so this one can only be restored as a copy.",
		);
	});

	it("say how many of a service's volumes a backup lacks", () => {
		const two: ItemConfig = {
			...config,
			volumes: [
				mounted(NOW, "web", "/data", { label: "immich-web-1 · /data" }),
				mounted(GONE, "web", "/data", { label: "immich-web-2 · /data" }),
			],
		};
		expect(
			whatOptions(stack, two, [], point([held(HELD, "web", "/data")]))[0]?.desc,
		).toBe(
			"1 volume and the project folder. Not in this backup: web · /data (holds 1 of 2).",
		);
	});

	it("are never called by their random name in the words of a restore", () => {
		expect(whatWords(stack, volume(HELD), config, taken)).toBe(
			"Volume web · /data",
		);
		expect(whatWords(stack, volume("c".repeat(64)), config)).toBe(
			"An unnamed volume",
		);
		expect(
			confirmRows(
				stack,
				{ ...initialDraft(stack), what: volume(HELD) },
				"9 Dec",
				config,
				[],
				taken,
			)[1],
		).toEqual(["What", "Volume web · /data"]);
		const copy = copyText(stack, volume(HELD));
		expect(copy).toContain("named after the service and the path");
		expect(copy).not.toMatch(RANDOM);
		const draft = { ...initialDraft(stack), what: volume(HELD) };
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

	it("offer no restore in place where the app has no volume now, neither alone nor with the whole stack", () => {
		expect(inPlaceBlocker(stack, config, volume(HELD_GONE), taken)).toBe(
			"worker has no unnamed volume at /cache now, so this one can only be restored as a copy.",
		);
		expect(inPlaceBlocker(stack, config, volume(HELD), taken)).toBeNull();
		expect(inPlaceBlocker(stack, config, { kind: "whole" }, taken)).toBe(
			"This backup holds worker · /cache, and the app has no unnamed volume there now. Restore the parts one by one, or the whole stack as a copy.",
		);
		expect(
			inPlaceBlocker(stack, config, { kind: "whole" }, point()),
		).toBeNull();
	});

	it("shows a path inside one by its place", () => {
		expect(changePathLabel(stack, `/data/${HELD}/notes.txt`, [taken])).toBe(
			"web · /data/notes.txt",
		);
		expect(changePathLabel(stack, `/data/${NOW}/a`)).toBe("unnamed volume/a");
		expect(changePathLabel(stack, "/data/pgdata/a")).toBe("/data/pgdata/a");
		expect(
			whatOptions(stack, config, [`/data/${HELD}/notes.txt`], taken).at(-1)
				?.desc,
		).toBe("1 file or folder picked: web · /data/notes.txt");
	});

	it("picked files of one are named by its place, as the backup says it", () => {
		expect(
			inPlaceBlocker(
				stack,
				config,
				{ kind: "paths", paths: [`/data/${HELD}`] },
				taken,
			),
		).toBe(
			"The volume web · /data is picked whole. Restore it from What, or pick what is inside it.",
		);
	});
});
