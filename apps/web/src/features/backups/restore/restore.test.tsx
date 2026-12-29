import { type ItemConfig, NEO_SELF_CONTENTS } from "@neo/shared";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { item, point } from "../test-fixtures";
import {
	buildRequest,
	confirmRows,
	copyText,
	initialDraft,
	inPlaceBlocker,
	inPlaceText,
	inPlaceWarning,
	madeOn,
	NEO_KEPT_ASIDE,
	overBlocker,
	RESTORED_DIR,
	type RestoreDraft,
	replaces,
	shownBox,
	stepProblem,
	whatOptions,
	whereWords,
} from "./model";
import { firstStep, RESTORE_STEPS } from "./steps";
import { BackupStep } from "./steps/BackupStep";
import { ConfirmStep } from "./steps/ConfirmStep";
import { WhereStep } from "./steps/WhereStep";
import type { RestoreContext } from "./types";

const stack = item({ kind: "stack", name: "immich" });
const machine = item({
	id: "vm-1",
	kind: "machine",
	name: "win11-desktop",
	group: "machines",
});
const neo = item({ id: "neo", kind: "neo", name: "neo", group: "neo" });
const folders = item({
	id: "fld-1",
	kind: "host-folders",
	name: "Photos",
	group: "this-host",
});

const STACK_CONFIG: ItemConfig = {
	kind: "stack",
	stack: "immich",
	volumes: [
		{ name: "pgdata", enabled: true, nfs: false },
		{ name: "cache", enabled: false, nfs: false },
		{ name: "media", enabled: true, nfs: true },
	],
	projectDir: true,
	stopDuringBackup: false,
	bindMounts: [],
};

const ctxOf = (over: Partial<RestoreContext> = {}): RestoreContext => ({
	points: [point()],
	pointsPending: false,
	pointsError: null,
	config: undefined,
	machine: undefined,
	blocker: null,
	overBlock: null,
	pools: ["tank"],
	boxes: [],
	zone: "Europe/Berlin",
	paths: [],
	...over,
});

/** The confirm step with a draft in place, to type into it. */
function ConfirmHarness() {
	const [draft, setDraft] = useState<RestoreDraft>({
		...initialDraft(stack, { pointId: "abcd1234" }),
		mode: "in-place",
	});
	return (
		<>
			<ConfirmStep
				item={stack}
				draft={draft}
				update={(patch) => setDraft((d) => ({ ...d, ...patch }))}
				ctx={ctxOf()}
			/>
			<output data-testid="confirm">{draft.confirm}</output>
		</>
	);
}

describe("the steps", () => {
	it("run Backup, What, Where, Changes, Confirm", () => {
		expect(RESTORE_STEPS.map((s) => s.id)).toEqual([
			"backup",
			"what",
			"where",
			"changes",
			"confirm",
		]);
	});

	it("start at Where when files were picked in Browse", () => {
		expect(firstStep({ paths: ["/a/b"] })).toBe("where");
		expect(firstStep({})).toBe("backup");
		expect(firstStep({ paths: [] })).toBe("backup");
	});
});

describe("what can be restored", () => {
	it("a machine only whole", () => {
		expect(whatOptions(machine, undefined).map((o) => o.id)).toEqual(["whole"]);
	});

	it("a stack: whole, each backed-up volume of its own (not NFS, not off), the project folder", () => {
		expect(whatOptions(stack, STACK_CONFIG).map((o) => o.id)).toEqual([
			"whole",
			"volume:pgdata",
			"project-dir",
		]);
	});

	it("adds the files picked in Browse", () => {
		const options = whatOptions(folders, undefined, ["/srv/a", "/srv/b"]);
		expect(options.map((o) => o.id)).toEqual(["whole", "paths"]);
		expect(options[1]?.what).toEqual({
			kind: "paths",
			paths: ["/srv/a", "/srv/b"],
		});
	});
});

describe("the words of each choice", () => {
	const whole = { kind: "whole" } as const;

	it("a copy of a stack volume names the new volume and leaves the original", () => {
		expect(copyText(stack, { kind: "volume", name: "pgdata" })).toContain(
			"pgdata-restored-",
		);
		expect(copyText(stack, { kind: "project-dir" })).toContain(
			"immich.restored-",
		);
		expect(copyText(stack, whole)).toContain("Safe");
	});

	it("a copy of folders or neod goes to the restore area", () => {
		expect(copyText(folders, whole)).toContain(RESTORED_DIR);
		expect(copyText(neo, whole)).toContain(RESTORED_DIR);
	});

	it("in place says what is kept aside for each kind", () => {
		expect(inPlaceText(folders, whole)).toContain(".neo-before-restore-");
		expect(inPlaceText(folders, whole)).toContain("inside");
		expect(inPlaceText(stack, whole)).toContain(".neo-before-restore-");
		expect(inPlaceText(stack, whole)).toContain("inside");
		expect(inPlaceText(stack, whole)).toContain("stopped first");
	});

	it("neod in place names the folder the restore really keeps the old data in, and everything it replaces", () => {
		const text = inPlaceText(neo, whole);
		// the swap keeps what it replaced in <restored>/neo-before-<id>, not in a folder of its own name
		expect(text).toContain(NEO_KEPT_ASIDE);
		expect(NEO_KEPT_ASIDE).toBe(`${RESTORED_DIR}/neo-before-…`);
		expect(text).not.toContain("before-restore");
		// every part of a backup of neo except its configuration file (kept to compare, never put in place) is listed
		for (const part of NEO_SELF_CONTENTS.included.filter(
			(c) => c.id !== "config" && c.id !== "memory",
		))
			expect(text.toLowerCase()).toContain(part.label.toLowerCase());
		// Memory's conversations are not replaced: only what is missing comes back
		expect(text).toContain("only what is missing is put back");
		expect(text).toContain("configuration");
		expect(text).toContain("stacks that are running are stopped");
		expect(inPlaceWarning(neo, "today").text).toContain(NEO_KEPT_ASIDE);
		expect(
			confirmRows(
				neo,
				{ ...initialDraft(neo), mode: "in-place" },
				"today",
			).find(([k]) => k === "Kept copy")?.[1],
		).toContain(NEO_KEPT_ASIDE);
	});

	it("a whole stack in place says it is restored part by part", () => {
		expect(inPlaceText(stack, whole)).toContain("one after the other");
	});

	it("folders are restored in place only when that cannot touch what the backup does not hold", () => {
		const cfg = (paths: string[], excludes: string[] = []): ItemConfig => ({
			kind: "host-folders",
			paths,
			excludes,
		});
		expect(inPlaceBlocker(folders, cfg(["/srv/photos"]))).toBeNull();
		expect(inPlaceBlocker(folders, cfg(["/mnt"]))).toMatch(/as a copy/);
		expect(inPlaceBlocker(folders, cfg(["/var/lib"]))).toMatch(/as a copy/);
		expect(inPlaceBlocker(folders, cfg(["/srv/photos"], ["*.tmp"]))).toMatch(
			/as a copy/,
		);
		expect(inPlaceBlocker(stack, STACK_CONFIG)).toBeNull();
		expect(inPlaceBlocker(folders, undefined)).toBeNull();
	});

	it("says where in words, per kind", () => {
		const draft = initialDraft(stack);
		expect(whereWords(stack, draft)).toContain("-restored");
		expect(whereWords(stack, { ...draft, mode: "in-place" })).toContain(
			"stopped, replaced and started again",
		);
		const m = initialDraft(machine);
		expect(whereWords(machine, m)).toBe(
			"A new machine, win11-desktop-restored",
		);
		expect(whereWords(machine, { ...m, vm: "over" })).toBe(
			"Over the machine win11-desktop",
		);
	});
});

describe("the typed name", () => {
	it("is asked for any replace and not for a copy", () => {
		const copy = initialDraft(stack);
		expect(replaces(stack, copy)).toBe(false);
		expect(replaces(stack, { ...copy, mode: "in-place" })).toBe(true);
		expect(replaces(machine, initialDraft(machine))).toBe(false);
		expect(replaces(machine, { ...initialDraft(machine), vm: "over" })).toBe(
			true,
		);
	});

	it("holds the confirm step until the full name is typed", () => {
		const draft: RestoreDraft = {
			...initialDraft(stack, { pointId: "abcd1234" }),
			mode: "in-place",
		};
		const ctx = { blocker: null, overBlock: null };
		expect(stepProblem("confirm", stack, draft, ctx)).toBe(
			"Type immich to confirm.",
		);
		expect(
			stepProblem("confirm", stack, { ...draft, confirm: "imm" }, ctx),
		).not.toBeNull();
		expect(
			stepProblem("confirm", stack, { ...draft, confirm: " immich " }, ctx),
		).toBeNull();
	});

	it("a copy needs no typed name", () => {
		const draft = initialDraft(stack, { pointId: "p" });
		expect(
			stepProblem("confirm", stack, draft, { blocker: null, overBlock: null }),
		).toBeNull();
	});

	it("the machine's full name is typed to restore over it", () => {
		const draft: RestoreDraft = {
			...initialDraft(machine, { pointId: "p" }),
			vm: "over",
		};
		const ctx = { blocker: null, overBlock: null };
		expect(stepProblem("confirm", machine, draft, ctx)).toBe(
			"Type win11-desktop to confirm.",
		);
		expect(
			stepProblem(
				"confirm",
				machine,
				{ ...draft, confirm: "win11-desktop" },
				ctx,
			),
		).toBeNull();
	});

	it("is typed into the confirm step's field", async () => {
		const user = userEvent.setup();
		render(<ConfirmHarness />);
		await user.type(screen.getByLabelText("Type immich to confirm"), "immich");
		expect(screen.getByTestId("confirm").textContent).toBe("immich");
	});
});

describe("restoring a machine", () => {
	it("keeps the old disks as a safety copy by default", () => {
		const draft = initialDraft(machine, { pointId: "p" });
		expect(draft.keepOld).toBe(true);
		const request = buildRequest(
			machine,
			{ ...draft, vm: "over", confirm: "win11-desktop" },
			{ poolChoice: false },
		);
		expect(request?.where).toMatchObject({ vm: "over", keepOld: true });
		expect(request?.confirm).toBe("win11-desktop");
	});

	it("shows the safety copy switched on, and the confirm row says so", () => {
		const draft: RestoreDraft = {
			...initialDraft(machine, { pointId: "p" }),
			vm: "over",
		};
		render(
			<WhereStep
				item={machine}
				draft={draft}
				update={() => {}}
				ctx={ctxOf()}
			/>,
		);
		const box = screen.getByRole("checkbox", {
			name: /Keep the old disks as a safety copy/,
		}) as HTMLInputElement;
		expect(box.checked).toBe(true);
	});

	it("asks which box only when there is another one, preselects the box of the machine, and sends the choice", async () => {
		const draft = initialDraft(machine, { pointId: "p" });
		const patches: unknown[] = [];
		const update = (patch: unknown) => patches.push(patch);
		const facts = {
			id: "m-1",
			box: "box-00000b02",
			state: "stopped",
			snapshotCount: 0,
			tpm: false,
			firmware: "bios",
			name: "win11-desktop",
		};
		const { rerender } = render(
			<WhereStep item={machine} draft={draft} update={update} ctx={ctxOf()} />,
		);
		expect(screen.queryByLabelText("Which box")).toBeNull();
		rerender(
			<WhereStep
				item={machine}
				draft={draft}
				update={update}
				ctx={ctxOf({
					machine: facts,
					boxes: [{ id: "box-00000b02", name: "Box 2" }],
				})}
			/>,
		);
		const select = screen.getByLabelText("Which box") as HTMLSelectElement;
		expect(select.value).toBe("box-00000b02");
		expect([...select.options].map((o) => o.text)).toEqual([
			"This server",
			"Box 2",
		]);
		await userEvent.selectOptions(select, "local");
		expect(patches).toContainEqual({ box: "local" });
		// (the sheet puts the box it shows into the draft before it sends it: `shownBox`)
		expect(
			buildRequest(machine, draft, { poolChoice: false })?.where,
		).not.toHaveProperty("box");
		expect(
			buildRequest(machine, { ...draft, box: "local" }, { poolChoice: false })
				?.where,
		).toMatchObject({ vm: "new", box: "local" });
		// a machine beside the first one gets an identity of its own, one in place of it does not
		await userEvent.click(
			screen.getByRole("checkbox", { name: /is still there/ }),
		);
		expect(patches).toContainEqual({ ownIdentity: true });
		expect(
			buildRequest(machine, draft, { poolChoice: false })?.where,
		).not.toHaveProperty("ownIdentity");
		expect(
			buildRequest(
				machine,
				{ ...draft, ownIdentity: true },
				{ poolChoice: false },
			)?.where,
		).toMatchObject({ vm: "new", ownIdentity: true });
		// a restore over the machine has no choice: it is replaced where it is
		rerender(
			<WhereStep
				item={machine}
				draft={{ ...draft, vm: "over" }}
				update={update}
				ctx={ctxOf({
					machine: facts,
					boxes: [{ id: "box-00000b02", name: "Box 2" }],
				})}
			/>,
		);
		expect(screen.queryByLabelText("Which box")).toBeNull();
	});

	it("names the box in the summary of a new machine when there is a choice", () => {
		const draft = initialDraft(machine, { pointId: "p" });
		const ctx = ctxOf({
			boxes: [{ id: "box-00000b02", name: "Box 2" }],
		});
		const { rerender } = render(
			<ConfirmStep
				item={machine}
				draft={{ ...draft, box: "box-00000b02" }}
				update={() => {}}
				ctx={ctx}
			/>,
		);
		expect(screen.getByText("Box")).toBeTruthy();
		expect(screen.getByText("Box 2")).toBeTruthy();
		rerender(
			<ConfirmStep
				item={machine}
				draft={{ ...draft, box: "box-00000b02" }}
				update={() => {}}
				ctx={ctxOf()}
			/>,
		);
		expect(screen.queryByText("Box")).toBeNull();
	});

	it("hides the pool choice with one pool and shows it with more", () => {
		const draft = initialDraft(machine, { pointId: "p" });
		const { rerender } = render(
			<WhereStep
				item={machine}
				draft={draft}
				update={() => {}}
				ctx={ctxOf()}
			/>,
		);
		expect(screen.queryByLabelText("Disk pool")).toBeNull();
		rerender(
			<WhereStep
				item={machine}
				draft={draft}
				update={() => {}}
				ctx={ctxOf({ pools: ["tank", "fast"] })}
			/>,
		);
		expect(screen.getByLabelText("Disk pool")).toBeTruthy();
	});

	it("says where the disks go when this server has a data disk, and only for a machine made here", () => {
		const draft = initialDraft(machine, { pointId: "p" });
		const view = (ctx: Partial<RestoreContext>, box: string | null = null) => (
			<WhereStep
				item={machine}
				draft={{ ...draft, box }}
				update={() => {}}
				ctx={ctxOf(ctx)}
			/>
		);
		const { rerender } = render(view({}));
		const said = () => screen.queryByText(/or to the system disk/);
		expect(said()).toBeNull();
		rerender(view({ dataDisks: true }));
		expect(said()).toBeTruthy();
		rerender(
			view(
				{ dataDisks: true, boxes: [{ id: "box-00000b02", name: "Two" }] },
				"box-00000b02",
			),
		);
		expect(said()).toBeNull();
	});

	it("refuses over the machine while it runs or has snapshots", () => {
		const facts = {
			id: "m-1",
			box: "local",
			state: "running",
			snapshotCount: 0,
			tpm: false,
			firmware: "bios",
			name: "win11-desktop",
		};
		expect(overBlocker(facts)).toBe("Shut down win11-desktop first.");
		expect(
			overBlocker({ ...facts, state: "stopped", snapshotCount: 2 }),
		).toMatch(/has snapshots/);
		expect(overBlocker({ ...facts, state: "stopped" })).toBeNull();
		expect(overBlocker(undefined)).toMatch(/no longer exists/);
	});

	it("holds the Where step for a bad name of a new machine", () => {
		const draft: RestoreDraft = {
			...initialDraft(machine, { pointId: "p" }),
			name: "Bad Name",
		};
		expect(
			stepProblem("where", machine, draft, { blocker: null, overBlock: null }),
		).toMatch(/lower-case/);
	});
});

describe("the box a new machine is shown and sent with", () => {
	const boxes = [{ id: "box-00000b02", name: "Box 2" }];
	const on = (box: string) => ({ box });

	it.each([
		["the chosen one", "local", on("box-00000b02"), boxes, "local"],
		["the box of the machine", null, on("box-00000b02"), boxes, "box-00000b02"],
		["this server without a machine", null, undefined, boxes, "local"],
		[
			"the machine's box where no choice is shown",
			null,
			on("box-00000b02"),
			[],
			"box-00000b02",
		],
		[
			"this server for a box that was removed",
			null,
			on("box-00000b03"),
			boxes,
			"local",
		],
	])("%s", (_what, chosen, vm, list, box) => {
		expect(shownBox(chosen, vm, list)).toBe(box);
	});

	it("is named in the result only when there is more than one", () => {
		expect(madeOn("local", on("local"), [])).toBe("");
		expect(madeOn("local", undefined, boxes)).toBe(" on this server");
		expect(madeOn("box-00000b02", undefined, boxes)).toBe(" on Box 2");
		// Settings is hidden here: no name is known
		expect(madeOn("box-00000b02", undefined, [])).toBe(" on the other box");
		expect(madeOn("local", undefined, boxes, "Attic")).toBe(" on Attic");
		expect(madeOn("local", on("local"), [], "Attic")).toBe("");
	});

	it("is this server's own name in the choice and the summary, once it has one", () => {
		const draft = initialDraft(machine, { pointId: "p" });
		const ctx = ctxOf({ boxes, serverName: "Attic" });
		render(
			<>
				<WhereStep item={machine} draft={draft} update={() => {}} ctx={ctx} />
				<ConfirmStep
					item={machine}
					draft={{ ...draft, box: "local" }}
					update={() => {}}
					ctx={ctx}
				/>
			</>,
		);
		const select = screen.getByLabelText("Which box") as HTMLSelectElement;
		expect([...select.options].map((o) => o.text)).toEqual(["Attic", "Box 2"]);
		expect(screen.getAllByText("Attic")).toHaveLength(2);
		expect(screen.queryByText("This server")).toBeNull();
	});
});

describe("the request", () => {
	it("is null until a backup is chosen", () => {
		expect(
			buildRequest(stack, initialDraft(stack), { poolChoice: false }),
		).toBeNull();
	});

	it("says copy or in-place with the typed name only in place", () => {
		const draft = initialDraft(stack, { pointId: "abcd1234" });
		expect(buildRequest(stack, draft, { poolChoice: false })).toEqual({
			itemId: stack.id,
			pointId: "abcd1234",
			what: { kind: "whole" },
			where: "copy",
		});
		expect(
			buildRequest(
				stack,
				{ ...draft, mode: "in-place", confirm: "immich" },
				{ poolChoice: false },
			),
		).toMatchObject({ where: "in-place", confirm: "immich" });
	});

	it("starts with the picked files as what", () => {
		const draft = initialDraft(folders, { paths: ["/srv/a"] });
		expect(draft.what).toEqual({ kind: "paths", paths: ["/srv/a"] });
	});

	it("blocks the first step with the share reason", () => {
		expect(
			stepProblem("backup", stack, initialDraft(stack, { pointId: "p" }), {
				blocker: "The backup share media is not mounted.",
				overBlock: null,
			}),
		).toMatch(/not mounted/);
		expect(
			stepProblem("backup", stack, initialDraft(stack), {
				blocker: null,
				overBlock: null,
			}),
		).toBe("Choose a backup.");
	});
});

describe("choosing another backup", () => {
	it("starts at the whole again when an unnamed volume was picked: which ones there are goes by the backup", async () => {
		const user = userEvent.setup();
		const patches: Partial<RestoreDraft>[] = [];
		render(
			<BackupStep
				item={stack}
				draft={{
					...initialDraft(stack, { pointId: "newer" }),
					what: { kind: "volume", name: "a".repeat(64) },
				}}
				update={(patch) => patches.push(patch)}
				ctx={ctxOf({
					points: [
						point({ pointId: "newer", at: 2_000_000 }),
						point({ pointId: "older", at: 1_000_000 }),
					],
				})}
			/>,
		);
		await user.click(screen.getAllByRole("radio")[1] as HTMLElement);
		expect(patches).toEqual([
			{ pointId: "older", what: { kind: "whole" }, mode: "copy", confirm: "" },
		]);
	});

	it.each([
		[
			"project folder",
			{ kind: "project-dir" as const },
			{ projectDir: true },
			{ projectDir: false },
		],
		[
			"bind mount",
			{ kind: "bind" as const, key: "media-0a1b2c3d" },
			{ binds: ["media-0a1b2c3d"] },
			{},
		],
	])(
		"starts at the whole again when the older backup has no %s that was picked",
		async (_part, what, held, older) => {
			const user = userEvent.setup();
			const patches: Partial<RestoreDraft>[] = [];
			render(
				<BackupStep
					item={stack}
					// a name typed to replace this one part must not stand for replacing the whole stack
					draft={{
						...initialDraft(stack, { pointId: "newer" }),
						what,
						mode: "in-place",
						confirm: "immich",
					}}
					update={(p) => patches.push(p)}
					ctx={ctxOf({
						points: [
							point({ pointId: "newer", at: 2_000_000, ...held }),
							point({ pointId: "older", at: 1_000_000, ...older }),
						],
					})}
				/>,
			);
			await user.click(screen.getAllByRole("radio")[1] as HTMLElement);
			expect(patches).toEqual([
				{
					pointId: "older",
					what: { kind: "whole" },
					mode: "copy",
					confirm: "",
				},
			]);
		},
	);

	it.each([
		[
			"lacks it",
			["cache"],
			{ pointId: "older", what: { kind: "whole" }, mode: "copy", confirm: "" },
		],
		["holds it too", ["pgdata"], { pointId: "older" }],
	])(
		"keeps a named volume that was picked only while the backup holds it: the older one %s",
		async (_case, volumes, patch) => {
			const user = userEvent.setup();
			const patches: Partial<RestoreDraft>[] = [];
			render(
				<BackupStep
					item={stack}
					draft={{
						...initialDraft(stack, { pointId: "newer" }),
						what: { kind: "volume", name: "pgdata" },
					}}
					update={(p) => patches.push(p)}
					ctx={ctxOf({
						points: [
							point({ pointId: "newer", at: 2_000_000, volumes: ["pgdata"] }),
							point({ pointId: "older", at: 1_000_000, volumes }),
						],
					})}
				/>,
			);
			await user.click(screen.getAllByRole("radio")[1] as HTMLElement);
			expect(patches).toEqual([patch]);
		},
	);
});
