import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { OwnerStep } from "@neo/host";
import {
	DiskTarget,
	DomainName,
	JobId,
	LAYER_TEXT,
	LayerCause,
	type LayerEndWire,
	LayerResult,
	MachineUuid,
	NeoError,
} from "@neo/shared";
import { z } from "zod";
import { writeFileAtomic } from "../stacks/compose-file.js";

// How the agent and the unit that holds a machine's layer talk: files in the unit's job folder. The agent writes the parameters before
// it starts the unit, a new word in `renew` to renew the lease and `end` to ask for the merge; the unit alone writes `layer.json`.

export const LAYER_KIND = "vm-layer";
export const PARAMS_FILE = "params.json";
export const STATE_FILE = "layer.json";
export const RENEW_FILE = "renew";
export const END_FILE = "end";
/** The layer unit's own time to merge after a stop, before systemd kills it (as the direct backup of box 1's own machines). */
export const STOP_SECONDS = 900;

export const VmLayerParams = z.strictObject({
	kind: z.literal(LAYER_KIND),
	/** "backup": make the layer, hold it, merge it. "merge": merge a layer that was left behind. */
	mode: z.enum(["backup", "merge"]),
	/** The backup run that names the layer. */
	run: JobId,
	name: DomainName,
	uuid: MachineUuid,
	targets: z.array(DiskTarget).max(32),
	floorBytes: z.number().int().min(0),
});
export type VmLayerParams = z.infer<typeof VmLayerParams>;

export const LayerState = z.strictObject({
	phase: z.enum(["starting", "held", "merging", "ended"]),
	/** Written before the merge starts. */
	cause: LayerCause.nullable(),
	result: LayerResult.nullable(),
	/** Null until the layer is in place. */
	disks: z
		.array(
			z.strictObject({
				target: z.string(),
				base: z.string(),
				overlay: z.string(),
			}),
		)
		.nullable(),
	overlayBytes: z.number().int().min(0),
	freeBytes: z.number().int().min(0),
	message: z.string(),
	ownerStep: z.string(),
	/** The layer was not made for a reason that passes: the same run may be asked for again. */
	busy: z.boolean().optional(),
});
export type LayerState = z.infer<typeof LayerState>;

export function readText(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

function read<T>(path: string, schema: z.ZodType<T>): T | null {
	const text = readText(path);
	if (text === null) return null;
	try {
		const parsed = schema.safeParse(JSON.parse(text));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/** Atomic and on the disk: what is written here is still true after a power cut. */
export const writeDurable = (path: string, text: string): void =>
	writeFileAtomic(path, text, { mode: 0o600, durable: true });

/** Atomic only: for what is written again every few seconds and says nothing after a restart (the lease, the room). */
export const writeAtomic = (path: string, text: string): void =>
	writeFileAtomic(path, text, { mode: 0o600 });

export const readLayerParams = (dir: string): VmLayerParams | null =>
	read(join(dir, PARAMS_FILE), VmLayerParams);

export const readLayerState = (dir: string): LayerState | null =>
	read(join(dir, STATE_FILE), LayerState);

/** `durable` for a new phase; the numbers of a held layer are only looked at while the unit lives. */
export const writeLayerState = (
	dir: string,
	state: LayerState,
	durable = true,
): void =>
	(durable ? writeDurable : writeAtomic)(
		join(dir, STATE_FILE),
		JSON.stringify(state),
	);

/**
 * The job id of the unit that merges a left-over layer of `run`: its own, so that what the unit of the run has answered stays as it
 * was (box 1 must never read "merged because you asked" where a later merge wrote it).
 */
export const mergeUnitId = (run: string): string =>
	createHash("sha256").update(`merge:${run}`).digest("hex").slice(0, 12);

/** A driver's words without the paths in them (a command for the owner names none; "qemu:///system" is not one). */
export const noPaths = (text: string): string =>
	text.replace(/(?<![\w:/.])\/[^\s'",;:)]+/g, "(a file)");

export const cutReason = (text: string): string =>
	noPaths(text).slice(0, LAYER_TEXT.REASON);

export const cutMessage = (text: string): string =>
	text.slice(0, LAYER_TEXT.MESSAGE);

/** What may be said of an error: a `NeoError`'s words without paths, else a fixed phrase. A step for the owner is kept apart. */
export function wordsOf(error: unknown): {
	message: string;
	ownerStep: string;
} {
	if (error instanceof OwnerStep)
		return {
			message: "There is a step to do on this computer first",
			ownerStep: cutMessage(error.message),
		};
	return {
		message:
			error instanceof NeoError
				? cutMessage(noPaths(error.message))
				: "The operation failed",
		ownerStep: "",
	};
}

/** The final answer of `vm.layer.end` and `vm.layer.merge`, from what the unit wrote. */
export const endOf = (state: LayerState): LayerEndWire => ({
	result: state.result ?? "failed",
	cause: state.cause ?? "stopped",
	message: cutMessage(state.message),
	ownerStep: cutMessage(state.ownerStep),
});
