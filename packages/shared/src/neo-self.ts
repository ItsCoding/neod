import { z } from "zod";
import { EpochMs } from "./terminal.js";

/**
 * neo's own backup and its restore in place (milestone B2): the wire shapes shared by the server, the helper's `neo.self.restore`
 * and the root program that makes the swap. What a backup holds is `NEO_SELF_CONTENTS` (backup-items.ts); this is how a restore is
 * staged and how its result is handed to the neo that starts afterwards.
 */

/** Below the staging folder (`NEO_STAGING_DIR`): `neo-self/<staging id>/` holds one restored snapshot until it is swapped in. */
export const NEO_SELF_STAGING_NAME = "neo-self";

/** The result of the last swap, written by root next to the restored copies; the next neo reads it once and reports it. */
export const NEO_SELF_RESULT_FILE = "neo-self-restore.json";

/**
 * The name of one staged restore, also the stamp of the folder that keeps what the swap replaced
 * (`/var/lib/neo/restored/neo-before-<staging id>/`): `YYYYMMDD-HHMM`, with `-<n>` when that minute was taken.
 */
export const NeoSelfStagingId = z
	.string()
	.regex(/^[0-9]{8}-[0-9]{4}(-[0-9]{1,3})?$/);
export type NeoSelfStagingId = z.infer<typeof NeoSelfStagingId>;

export const NeoSelfRestoreArgs = z.strictObject({
	stagingId: NeoSelfStagingId,
});
export const NeoSelfRestoreResult = z.strictObject({
	started: z.literal(true),
});

/**
 * What the neo that stages a restore tells the swap, as `meta.json` in the staged folder. The swap only copies it into its
 * result, so the neo that starts afterwards can say which run this was and where the copy of the old database is.
 */
export const NeoSelfStagedMeta = z.strictObject({
	/** The run (`backup_run.id`) of the restore, to settle it after the restart. */
	runId: z.string().min(1).max(64),
	startedAt: EpochMs,
	snapshotId: z.string().regex(/^[a-f0-9]{8,64}$/),
	/** The online copy of the database taken before the restore began; null when the restore did not take one. */
	preRestoreCopy: z.string().max(400).nullable(),
});
export type NeoSelfStagedMeta = z.infer<typeof NeoSelfStagedMeta>;

/** What the swap leaves for the next neo. `ok` says the swap went through; `healthy` that neo answered afterwards. */
export const NeoSelfSwapResult = z.strictObject({
	v: z.literal(1),
	stagingId: NeoSelfStagingId,
	at: EpochMs,
	ok: z.boolean(),
	healthy: z.boolean(),
	message: z.string().max(500),
	/** `/var/lib/neo/restored/neo-before-<id>`: what the swap replaced. */
	keptAside: z.string().max(400).nullable(),
	meta: NeoSelfStagedMeta.nullable(),
});
export type NeoSelfSwapResult = z.infer<typeof NeoSelfSwapResult>;

/**
 * Written by neo before an in-place restore swaps the folders of the stacks (`/srv/stacks`, the generated files): the stacks that
 * were running and that it stopped for it. The swap replaces the folders their containers use, so a restore of neo stops them first;
 * the neo that starts after the swap (restored, or the old one when the swap was undone) starts them again from the folders that
 * are there then, and removes the file.
 */
export const NEO_SELF_STOPPED_FILE = "neo-self-stopped-stacks.json";
export const NeoSelfStoppedStacks = z.strictObject({
	v: z.literal(1),
	at: EpochMs,
	stacks: z.array(z.string().min(1).max(64)).max(500),
});
export type NeoSelfStoppedStacks = z.infer<typeof NeoSelfStoppedStacks>;
