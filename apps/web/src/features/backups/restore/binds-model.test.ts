import { bindKey, type ItemConfig, type RestorePointView } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { item } from "../test-fixtures";
import {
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

// What a restore of a stack's bind mounts says and allows (B8): the words describe what the server does.

const stack = item({ kind: "stack", name: "immich" });
const MEDIA = "/srv/media";
const CONF = "/srv/conf/app.toml";
const config = (
	binds: { source: string; problem?: string | null; file?: boolean }[],
): ItemConfig => ({
	kind: "stack",
	stack: "immich",
	volumes: [{ name: "pgdata", enabled: true, nfs: false }],
	projectDir: true,
	stopDuringBackup: false,
	bindMounts: binds.map((b) => ({ ...b, enabled: true })),
});
const point = (binds: string[]): RestorePointView => ({
	pointId: "p1",
	at: 1,
	bytes: null,
	consistency: null,
	verifiedAt: null,
	snapshotId: "a".repeat(64),
	folder: null,
	binds,
});

describe("what can be chosen", () => {
	it("each bind mount of the backup is a choice, named by its host folder; one the stack lost is said so", () => {
		const gone = bindKey("/srv/gone");
		const options = whatOptions(
			stack,
			config([{ source: MEDIA }]),
			[],
			point([bindKey(MEDIA), gone]),
		);
		expect(options.map((o) => o.id)).toEqual([
			"whole",
			"volume:pgdata",
			"project-dir",
			`bind:${bindKey(MEDIA)}`,
			`bind:${gone}`,
		]);
		expect(options[0]?.desc).toContain("2 bind mounts");
		expect(options[3]).toMatchObject({
			title: "Bind mount /srv/media",
			what: { kind: "bind", key: bindKey(MEDIA) },
		});
		expect(options[4]?.title).toBe(`Bind mount ${gone}`);
		expect(options[4]?.desc).toMatch(/only be restored as a copy/);
	});

	it("a backup without bind mounts offers none", () => {
		expect(
			whatOptions(stack, config([{ source: MEDIA }]), [], point([])).map(
				(o) => o.id,
			),
		).toEqual(["whole", "volume:pgdata", "project-dir"]);
	});
});

describe("the words", () => {
	const what = { kind: "bind" as const, key: bindKey(MEDIA) };
	const draft = { ...initialDraft(stack), what };

	it("a copy goes to the restore area, never next to the host folder", () => {
		expect(copyText(stack, what)).toMatch(/restore area/);
		expect(copyText(stack, what)).toMatch(/nothing is written next to it/);
		const whole = copyText(stack, { kind: "whole" }, point([bindKey(MEDIA)]));
		expect(whole).toMatch(
			/bind mount come back into new folders of the restore area/,
		);
		expect(copyText(stack, { kind: "whole" }, point([]))).not.toMatch(/bind/);
		expect(whereWords(stack, draft, config([{ source: MEDIA }]))).toContain(
			"restore area",
		);
	});

	it("in place says what moves where, and who stops", () => {
		const text = inPlaceText(stack, what, config([{ source: MEDIA }]));
		expect(text).toContain("/srv/media");
		expect(text).toContain(".neo-before-restore-<date>");
		expect(text).toContain("inside that folder");
		expect(text).toMatch(/stopped first/);
		expect(inPlaceWarning(stack, "9 Dec", what).title).toBe(
			"The live folder is replaced",
		);
		const whole = inPlaceText(
			stack,
			{ kind: "whole" },
			config([{ source: MEDIA }]),
			point([bindKey(MEDIA)]),
		);
		expect(whole).toMatch(/then each bind mount/);
		expect(whole).toMatch(/comes back as a copy/);
		expect(
			whereWords(stack, { ...draft, mode: "in-place" }, config([])),
		).toMatch(/host folder is replaced/);
	});

	it("the confirm step names the bind mount and where the old content goes", () => {
		const rows = confirmRows(
			stack,
			{ ...draft, mode: "in-place" },
			"today",
			config([{ source: MEDIA }]),
		);
		expect(rows).toContainEqual(["What", "Bind mount /srv/media"]);
		expect(rows.find(([k]) => k === "Old content")?.[1]).toContain(
			"inside the host folder",
		);
		expect(whatWords(stack, what)).toBe(`Bind mount ${bindKey(MEDIA)}`);
	});
});

describe("when in place is not offered", () => {
	const key = bindKey(MEDIA);
	it("a bind mount of the stack today may be replaced", () => {
		expect(
			inPlaceBlocker(stack, config([{ source: MEDIA }]), { kind: "bind", key }),
		).toBeNull();
	});
	it("one the stack does not bind any more, one file and a refused folder are copy-only", () => {
		expect(inPlaceBlocker(stack, config([]), { kind: "bind", key })).toMatch(
			/does not bind this folder any more/,
		);
		expect(
			inPlaceBlocker(stack, config([{ source: CONF, file: true }]), {
				kind: "bind",
				key: bindKey(CONF),
			}),
		).toMatch(/one file/);
		expect(
			inPlaceBlocker(
				stack,
				config([{ source: MEDIA, problem: "The folder is a system folder" }]),
				{ kind: "bind", key },
			),
		).toMatch(/system folder/);
	});
	it("picked files of a bind mount follow the same rules; the bind mount itself is a choice of What", () => {
		const cfg = config([{ source: MEDIA }, { source: CONF, file: true }]);
		const picked = (p: string) => ({ kind: "paths" as const, paths: [p] });
		expect(
			inPlaceBlocker(stack, cfg, picked(`/data/_bind/${key}/photos/a.jpg`)),
		).toBeNull();
		expect(inPlaceBlocker(stack, cfg, picked(`/data/_bind/${key}`))).toMatch(
			/picked whole/,
		);
		expect(
			inPlaceBlocker(stack, cfg, picked("/data/_bind/other-0a1b2c3d/x")),
		).toMatch(/does not bind this folder any more/);
	});
});
