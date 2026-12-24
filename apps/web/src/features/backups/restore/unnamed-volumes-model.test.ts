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
	inPlaceText,
	inPlaceWarning,
	whatOptions,
	whatWords,
	whereWords,
} from "./model";

// What a restore says about a stack's volumes that have no name of their own: by service and path, never the random name.
// Which of them there are to restore is what the chosen backup holds; whether one can go back in place is what the server
// says with that backup. The sheet judges neither from today's settings.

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
const held = (name: string, label: string, blocked?: string) => ({
	name,
	label,
	...(blocked ? { blocked } : {}),
});
const point = (more: Partial<RestorePointView> = {}) =>
	({ pointId: "p1", ...more }) as RestorePointView;
const NO_PLACE =
	"worker has no volume at /cache now, so there is nothing to restore into. Restore this volume as a copy, or deploy the app so that it has one there again.";
const WHOLE = `${NO_PLACE} The other parts can be restored one by one.`;
/** A backup that holds the volume of web, under the name it had then, and one of a service that has none now. */
const taken = point({
	unnamed: [
		held(HELD, "web · /data"),
		held(HELD_GONE, "worker · /cache", NO_PLACE),
	],
	wholeBlocked: WHOLE,
});
const RANDOM = /[0-9a-f]{64}/;
const volume = (name: string) => ({ kind: "volume" as const, name });
const whole = { kind: "whole" as const };
const picked = (root: string) => ({
	kind: "paths" as const,
	paths: [`/data/${root}/notes.txt`],
});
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
			"Only this volume. It can only be restored as a copy now.",
		);
		expect(words(taken)).not.toMatch(RANDOM);
	});

	it("an older backup offers none, counts none and says what the server says it lacks", () => {
		const older = point({ lacking: ["web · /data (holds 1 of 2)", "db · /x"] });
		expect(titles(older)).toEqual([
			"The whole stack",
			"Volume pgdata",
			"The project folder",
		]);
		expect(whatOptions(stack, config, [], older)[0]?.desc).toBe(
			"1 volume and the project folder. Not in this backup: web · /data (holds 1 of 2), db · /x.",
		);
		// nothing said, nothing claimed: today's settings are not held against the backup
		for (const at of [point(), undefined])
			expect(whatOptions(stack, config, [], at)[0]?.desc).toBe(
				"1 volume and the project folder.",
			);
	});

	it("named volumes and the project folder go by the chosen backup too, not by today's settings", () => {
		// "pgdata" was added after this backup, "old_cache" switched off since, and the project folder was not backed up then
		const then = point({ volumes: ["old_cache"], projectDir: false });
		const options = whatOptions(stack, config, [], then);
		expect(options.map((o) => o.title)).toEqual([
			"The whole stack",
			"Volume old_cache",
		]);
		expect(options[0]?.desc).toBe("1 volume.");
	});

	it("name no project folder in a restore of the whole stack from a backup that holds none", () => {
		const draft = initialDraft(stack);
		const said = (at: RestorePointView) =>
			[
				inPlaceText(stack, whole, config, at),
				inPlaceWarning(stack, "9 Dec", whole, config, at).text,
				copyText(stack, whole, at),
				whereWords(stack, draft, config, at),
				whereWords(stack, { ...draft, mode: "in-place" }, config, at),
			].join(" ");
		expect(said(point({ projectDir: false }))).not.toMatch(/project|folder, /i);
		expect(said(point({ projectDir: false }))).not.toContain("new folder");
		expect(said(point({ projectDir: true }))).toContain("project folder");
		expect(said(point({ projectDir: true }))).toContain("a new folder");
	});

	it("say of a volume that is on the NAS now that its copy is made on this computer's disk", () => {
		const nas: ItemConfig = {
			...config,
			volumes: [{ name: "media", enabled: true, nfs: true }],
		};
		const at = point({ volumes: ["media"] });
		expect(copyText(stack, volume("media"), at, nas)).toBe(
			"The volume media stays on the NAS, untouched. The copy is a new volume on this computer's disk, called media-restored-<date>, and needs room there.",
		);
		expect(copyText(stack, whole, at, nas)).toContain(
			"The copy of media is made on this computer's disk, not on the NAS, and needs room there.",
		);
		expect(copyText(stack, whole, at, config)).not.toContain("NAS");
	});

	it("block in place only what the server says it would refuse: one volume, the whole stack, picked files", () => {
		expect(inPlaceBlocker(stack, config, volume(HELD_GONE), taken)).toBe(
			NO_PLACE,
		);
		expect(inPlaceBlocker(stack, config, whole, taken)).toBe(WHOLE);
		expect(inPlaceBlocker(stack, config, picked(HELD_GONE), taken)).toBe(
			NO_PLACE,
		);
		expect(inPlaceBlocker(stack, config, volume(HELD), taken)).toBeNull();
		expect(inPlaceBlocker(stack, config, picked(HELD), taken)).toBeNull();
		expect(inPlaceBlocker(stack, config, volume("pgdata"), taken)).toBeNull();
		expect(inPlaceBlocker(stack, config, whole, point())).toBeNull();
	});

	// the restore would refuse these at Go, the whole stack only after it had restored other parts
	it("block in place a named volume the backup holds that the stack has no more, or has on the NAS now", () => {
		const now: ItemConfig = {
			...config,
			volumes: [
				{ name: "pgdata", enabled: true, nfs: false },
				{ name: "media", enabled: true, nfs: true },
			],
		};
		for (const [name, why] of [
			["old_cache", "does not exist now"],
			["media", "is on the NAS now"],
		] as const) {
			const at = point({ volumes: ["pgdata", name] });
			expect(inPlaceBlocker(stack, now, volume(name), at)).toBe(
				`The volume ${name} ${why}, so it can only be restored as a copy.`,
			);
			expect(inPlaceBlocker(stack, now, whole, at)).toBe(
				`The volume ${name} ${why}, so the whole stack can only be restored as a copy. The other parts can be restored one by one.`,
			);
			expect(inPlaceBlocker(stack, now, volume("pgdata"), at)).toBeNull();
		}
	});

	it("judge nothing from today's settings: a place that has a named volume now is not called empty", () => {
		// the unnamed volume got a name in the compose file: the settings list only the named one, with no place
		const named: ItemConfig = {
			...config,
			volumes: [{ name: "immich_data", enabled: true, nfs: false }],
		};
		const at = point({ unnamed: [held(HELD, "web · /data")] });
		for (const what of [volume(HELD), whole, picked(HELD)])
			expect(inPlaceBlocker(stack, named, what, at)).toBeNull();
		expect(
			whatOptions(stack, named, [], at).map((o) => o.desc),
		).not.toContainEqual(expect.stringContaining("can only"));
		// and the other way round: the server's word stands although the settings list a volume at that path
		const refused = point({
			unnamed: [held(HELD, "web · /data", "On the NAS now.")],
		});
		expect(inPlaceBlocker(stack, config, volume(HELD), refused)).toBe(
			"On the NAS now.",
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
