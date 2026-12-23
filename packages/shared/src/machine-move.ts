import { z } from "zod";
import { BoxId } from "./ids.js";
import { DomainName, MachineUuid } from "./machines.js";

// Moving a machine from one box to the other (second box, phase 2, milestone 3): what is asked, what is checked, what is kept.

const OpId = z.uuid();

/** One thing that is looked at before anything stops. `ok: false` refuses the move and `fix` says what to change; `warning` is ok with a remark. */
export const MoveCheck = z.object({
	id: z.string().max(40),
	ok: z.boolean(),
	/** What was found, in words for the owner. */
	text: z.string().max(400),
	/** What to change when the check is refused; null when it passed. */
	fix: z.string().max(400).nullable(),
	/** A check that passed with something the owner should know (a missing processor feature). */
	warning: z.boolean().default(false),
});
export type MoveCheck = z.infer<typeof MoveCheck>;

export const MoveCheckInput = z.strictObject({
	name: DomainName,
	to: BoxId,
	/** Look at the backup before the move too (off: the move is checked without one). */
	backup: z.boolean().optional(),
});
export type MoveCheckInput = z.infer<typeof MoveCheckInput>;

export const MoveCheckResult = z.object({
	checks: z.array(MoveCheck),
	/** The bytes that cross the connection: the length of every disk file as the source gives it. */
	copyBytes: z.number().int().min(0),
	/** From the speed measured between the two boxes at the last move or copy; null when no speed has been measured yet. */
	estimateSeconds: z.number().int().min(0).nullable(),
	/** The measured speed the estimate is made from (bytes per second), null when none is known. */
	bytesPerSecond: z.number().min(0).nullable(),
});
export type MoveCheckResult = z.infer<typeof MoveCheckResult>;

export const MoveInput = z.strictObject({
	name: DomainName,
	to: BoxId,
	/** A backup of the stopped machine first (on by default); a failed backup ends the move and starts the machine again. */
	backup: z.boolean(),
	opId: OpId,
});
export type MoveInput = z.infer<typeof MoveInput>;

export const MoveBackInput = z.strictObject({ name: DomainName, opId: OpId });
export type MoveBackInput = z.infer<typeof MoveBackInput>;

export const OriginalDeleteInput = z.strictObject({
	uuid: MachineUuid,
	opId: OpId,
});
export type OriginalDeleteInput = z.infer<typeof OriginalDeleteInput>;

/**
 * The dialog "Settle this move" is not approved by the owner yet: Home has no button for it and no text tells the owner to settle.
 * Set to true to bring the button and its words back.
 */
export const SETTLE_APPROVED: boolean = false;

/** What is said instead of "settle it": neod is still at it, and nothing is lost by waiting. */
export const MOVE_RETRIES =
	"neod tries again every 5 minutes and when both boxes answer. Nothing is deleted.";

/**
 * "Settle this move": a move that cannot finish by itself. `lost` says a box that is offline is gone for good (neod then does not wait
 * for it). The plan is read first (nothing changes); the action is critical and deletes nothing.
 */
export const MoveSettleInput = z.strictObject({
	uuid: MachineUuid,
	lost: BoxId.optional(),
});
export type MoveSettleInput = z.infer<typeof MoveSettleInput>;

/**
 * What settling may do: `forget` the move, `define-original` again, `keep-copy` (close the move), `forget-known` (what a box that is gone
 * for good last listed), or `keep:<box>` (a machine defined on two boxes: keep the one on that box, remove the other's definition).
 */
export const SettleChoiceId = z
	.string()
	.regex(
		/^(?:forget|define-original|keep-copy|forget-known|keep:(?:local|box-[0-9a-f]{8}))$/,
	);
export type SettleChoiceId = z.infer<typeof SettleChoiceId>;

/** The owner settles by the plan they read: `choice` is one of its choices and `seen` its `seen`; a plan that changed is refused. */
export const MoveSettleRunInput = MoveSettleInput.extend({
	choice: SettleChoiceId,
	seen: z.string().regex(/^[0-9a-f]{16}$/),
	opId: OpId,
});
export type MoveSettleRunInput = z.infer<typeof MoveSettleRunInput>;

/**
 * What neod sees of a move that is stuck, or of a machine that is defined on two boxes, and what "Settle" would do about it, in plain
 * words. The id on Home is `machine-move:<uuid>` for both.
 */
export const MoveSettlePlan = z.object({
	name: DomainName,
	/** One line per box: is the machine defined there, are its disks there. */
	facts: z.array(z.string().max(500)).max(8),
	/** What the owner may do now, each with what it does; empty when nothing can be done (see `refused`). */
	choices: z
		.array(
			z.object({
				id: SettleChoiceId,
				label: z.string().max(100),
				will: z.string().max(1200),
			}),
		)
		.max(2),
	/** What the owner risks with a box called gone for good; shown before the choice. */
	warning: z.string().max(800).nullable(),
	/** Why nothing is done, and what the owner can do instead. */
	refused: z.string().max(1000).nullable(),
	/** A short digest of the plan: settling is refused when the plan is not the one the owner read. */
	seen: z.string().regex(/^[0-9a-f]{16}$/),
	/** The boxes that do not answer; `canBeLost` when the box is offline, so the owner may say it is gone for good. */
	away: z
		.array(
			z.object({
				box: BoxId,
				label: z.string().max(100),
				canBeLost: z.boolean(),
			}),
		)
		.max(2),
});
export type MoveSettlePlan = z.infer<typeof MoveSettlePlan>;

export const OriginalState = z.enum([
	"copying",
	"moving",
	"undoing",
	"kept",
	"going-back",
	"deleting",
]);
export type OriginalState = z.infer<typeof OriginalState>;

export const OriginalVolume = z.object({
	pool: z.string().max(40),
	volume: z.string().max(300),
	bytes: z.number().int().min(0),
});
export type OriginalVolume = z.infer<typeof OriginalVolume>;

/** The original of a moved machine, as the machines list shows it on its first box: "Moved to <box>". */
export const OriginalView = z.object({
	uuid: MachineUuid,
	name: DomainName,
	fromBox: BoxId,
	toBox: BoxId,
	state: OriginalState,
	movedAt: z.number().int().min(0),
	/** What the original still takes on its box (the sum of its disk files). */
	bytes: z.number().int().min(0),
	volumes: z.array(OriginalVolume),
	/** Going back and deleting are offered only for a move that is done (`kept`). */
	canGoBack: z.boolean(),
	canDelete: z.boolean(),
});
export type OriginalView = z.infer<typeof OriginalView>;

/** What the job `machine.move` is given. The boxes are ids; `local` is this server. */
export const MachineMoveParams = z.object({
	name: DomainName,
	uuid: MachineUuid,
	from: BoxId,
	to: BoxId,
	backup: z.boolean(),
});
export type MachineMoveParams = z.infer<typeof MachineMoveParams>;

/** What the job `machine.moveback` is given: the machine whose original is kept. */
export const MachineMoveBackParams = z.object({
	name: DomainName,
	uuid: MachineUuid,
});
export type MachineMoveBackParams = z.infer<typeof MachineMoveBackParams>;
