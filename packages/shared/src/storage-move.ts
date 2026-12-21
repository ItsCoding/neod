import { z } from "zod";
import { ICloudTarget } from "./icloud.js";
import { EpochMs } from "./terminal.js";

// "Move..." of a managed folder (docs/storage-order.md): what the panel shows before it moves iCloud's folders, and what it asks.
// The generic pieces (plan, fingerprint, panel rule) are in `apps/server/src/storage/move-folder.ts`.

/** A folder over this many bytes (or one that crosses shares) is moved faster in the NAS's own panel, where there is one. */
export const PANEL_BYTES = 5_000_000_000;

/** What kind of NAS a server is, set by the owner once; neod never asks the NAS (no connection of its own). */
export const NasPanel = z.enum(["ugreen", "synology", "other-panel", "none"]);
export type NasPanel = z.infer<typeof NasPanel>;

/** What a move of iCloud's folders is about: one part to a new place, or a legacy archive cut into Drive and Photos. */
export const ICloudMovePart = z.enum(["drive", "photos", "split"]);
export type ICloudMovePart = z.infer<typeof ICloudMovePart>;

const moveShape = {
	part: ICloudMovePart,
	/** Where Drive goes (`drive`, `split`). */
	drive: ICloudTarget.optional(),
	/** Where Photos go (`photos`, `split`). */
	photos: ICloudTarget.optional(),
};

const moveProblem = (v: {
	part: ICloudMovePart;
	drive?: unknown;
	photos?: unknown;
}): boolean =>
	v.part === "drive"
		? v.drive !== undefined && v.photos === undefined
		: v.part === "photos"
			? v.photos !== undefined && v.drive === undefined
			: v.drive !== undefined || v.photos !== undefined;

const MOVE_MESSAGE =
	"Give the new folder of the part that moves (Drive or Photos), or of each part when the one folder is cut in two.";

export const ICloudMoveInput = z
	.strictObject(moveShape)
	.refine(moveProblem, { message: MOVE_MESSAGE });
export type ICloudMoveInput = z.infer<typeof ICloudMoveInput>;

export const ICloudMoveStartInput = z
	.strictObject({
		...moveShape,
		/** `neod` copies and checks here; `panel`: the owner moves it in the NAS panel and presses "I moved it". */
		how: z.enum(["neod", "panel"]),
		/** The owner has seen the change of Immich's stack and agrees (needed when Immich is chosen and Photos move). */
		confirmStack: z.boolean(),
	})
	.refine(moveProblem, { message: MOVE_MESSAGE });
export type ICloudMoveStartInput = z.infer<typeof ICloudMoveStartInput>;

/** One folder that moves: where it is and where it goes, as the owner knows the paths. */
export const ICloudMoveLeg = z.strictObject({
	part: z.enum(["drive", "photos"]),
	from: z.string().max(600),
	to: z.string().max(600),
	files: z.number().int().nonnegative(),
	bytes: z.number().int().nonnegative(),
	freeBytes: z.number().int().nonnegative(),
	/** One rename on one file system: no copy, no old folder to keep. */
	sameFs: z.boolean(),
	/** A stopped move of these two folders is there: it goes on where it was. */
	resume: z.boolean(),
});
export type ICloudMoveLeg = z.infer<typeof ICloudMoveLeg>;

/** What the preview says of the change in Immich's stack. */
export const ICloudMoveStack = z.strictObject({
	container: z.string().max(128),
	/** The stack (compose project) the container belongs to; null: not a stack of this panel. */
	stack: z.string().max(100).nullable(),
	/**
	 * `auto`: neod makes a new revision and deploys it after the owner agrees; `manual`: the owner changes the file and presses Done;
	 * `none`: the container sees the new folder already, only the library's import path may change.
	 */
	mode: z.enum(["auto", "manual", "none"]),
	why: z.string().max(300).nullable(),
	oldLine: z.string().max(700).nullable(),
	newLine: z.string().max(700),
	/** Where the container sees the pictures, before and after (the library's import path). */
	oldImportPath: z.string().max(600).nullable(),
	newImportPath: z.string().max(600).nullable(),
});
export type ICloudMoveStack = z.infer<typeof ICloudMoveStack>;

export const ICloudMovePreview = z.strictObject({
	legs: z.array(ICloudMoveLeg).min(1).max(2),
	/** The legacy folder is cut in two and then kept under its old name. */
	split: z.boolean(),
	/** Suggest the NAS panel (over 5 GB or across shares, on a NAS with such a panel); "Ignore, copy anyway" is always offered. */
	suggestPanel: z.boolean(),
	/** The panel's source and target for each leg, as paths on the NAS side; empty when the panel is not suggested. */
	panel: z.array(
		z.strictObject({
			part: z.enum(["drive", "photos"]),
			from: z.string(),
			to: z.string(),
		}),
	),
	/** The NFS server of the folders when it is not yet said what kind of NAS it is (the page asks once). */
	unknownPanelServer: z.string().max(253).nullable(),
	stack: ICloudMoveStack.nullable(),
	/** Things the owner should know (Immich may not read the new folder, an account that is not idle, ...). */
	notes: z.array(z.string().max(300)).max(10),
});
export type ICloudMovePreview = z.infer<typeof ICloudMovePreview>;

export const ICloudMoveWaiting = z.enum(["panel", "stack"]);
export type ICloudMoveWaiting = z.infer<typeof ICloudMoveWaiting>;

/** What the owner can undo of the last move. */
export const ICloudMoveUndo = z.strictObject({
	at: EpochMs,
	/** The old folders that were kept (each named `_old-...`, or the original place for a panel move). */
	kept: z.array(z.string().max(600)).max(3),
	/** Neod can put the settings (and the stack) back; a panel move is undone in the panel. */
	canUndo: z.boolean(),
});
export type ICloudMoveUndo = z.infer<typeof ICloudMoveUndo>;

export const ICloudMoveState = z.strictObject({
	jobId: z.string().nullable(),
	/** The step the move is on, in words; null when none runs. */
	phase: z.string().max(200).nullable(),
	waiting: ICloudMoveWaiting.nullable(),
	/** What the owner does while it waits (the panel's folders, or the line to put into the stack's file). */
	panel: z.array(
		z.strictObject({
			part: z.enum(["drive", "photos"]),
			from: z.string(),
			to: z.string(),
		}),
	),
	error: z.string().max(500).nullable(),
	undo: ICloudMoveUndo.nullable(),
});
export type ICloudMoveState = z.infer<typeof ICloudMoveState>;

export const ICloudMovePanelServerInput = z.strictObject({
	server: z.string().min(1).max(253),
	kind: NasPanel,
});
export type ICloudMovePanelServerInput = z.infer<
	typeof ICloudMovePanelServerInput
>;
