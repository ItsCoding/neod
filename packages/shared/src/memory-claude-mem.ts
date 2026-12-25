import { z } from "zod";
import {
	HelloReply,
	MemoryAnswer,
	MemoryId,
	MemoryLocalId,
	MemoryName,
	MemoryStop,
} from "./memory.js";
import { MemoryImportedNote, MemoryImportedSummary } from "./memory-import.js";

// What a computer and neod say to each other to import what claude-mem collected there (`POST /api/memory/device/import`),
// and what the owner's screen asks. Nothing of a project leaves a computer unless its folder is answered Yes, or, for a
// claude-mem project whose folder is gone, the owner gave its name a project in neod. The plugin reads and maps
// (`mapObservation`, `mapSummary`); neod adds who and where, keys each thing against doubles and keeps deleted ones out.

/** The most notes and summaries, together, of one request. */
export const MEMORY_CLAUDE_MEM_ITEMS_MAX = 100;
/** The most folders, and the most claude-mem projects without one, a computer tells of. */
export const MEMORY_CLAUDE_MEM_PROJECTS_MAX = 200;

const Count = z.number().int().nonnegative();
const At = z.number().int().nonnegative();
/** Claude Code's id of the session (`content_session_id`); absent where claude-mem does not know it. */
const session = MemoryId.optional();

export const ClaudeMemNoteInput = z.strictObject({
	...MemoryImportedNote.shape,
	/** claude-mem's `content_hash`. */
	hash: z.string().min(1).max(200),
	session,
});
export type ClaudeMemNoteInput = z.infer<typeof ClaudeMemNoteInput>;

export const ClaudeMemSummaryInput = z.strictObject({
	...MemoryImportedSummary.shape,
	/** claude-mem's `session_id` of the summary, and `created_at_epoch` as it stands there: what it is known again by. */
	of: z.string().min(1).max(200),
	created: z.number().nonnegative(),
	session,
});
export type ClaudeMemSummaryInput = z.infer<typeof ClaudeMemSummaryInput>;

/**
 * What the computer has: all notes of claude-mem, those of each folder answered Yes, and of the projects of claude-mem
 * whose folder it no longer finds how many there are. Their names only after the owner asked for them (`claudeMemNames`
 * in the hello), and never one of a folder the computer knows as not answered Yes. Folders answered anything else are not
 * named, here or anywhere.
 */
export const ClaudeMemFound = z.strictObject({
	total: Count,
	folders: z
		.array(z.strictObject({ localId: MemoryLocalId, notes: Count }))
		.max(MEMORY_CLAUDE_MEM_PROJECTS_MAX),
	unfiled: Count,
	names: z
		.array(z.strictObject({ name: MemoryName, notes: Count }))
		.max(MEMORY_CLAUDE_MEM_PROJECTS_MAX)
		.optional(),
	/** claude-mem there answers in a way neod cannot read, so nothing is imported from it. */
	stopped: z.literal(true).optional(),
});
export type ClaudeMemFound = z.infer<typeof ClaudeMemFound>;

/** How far the computer is, and what its own mapping left out; each the whole so far, not this request's. */
export const ClaudeMemProgress = z.strictObject({
	done: Count,
	total: Count,
	/** Notes of a kind that is not imported. */
	leftKind: Count,
	/** Notes and summaries with nothing in them. */
	leftEmpty: Count,
	/** Written before what the folder's Yes takes. */
	leftOlder: Count.optional(),
	/** Notes that name a file outside the project's folder. */
	leftOutside: Count.optional(),
	/** Notes and summaries that read like a permission. */
	leftUnsafe: Count.optional(),
});
export type ClaudeMemProgress = z.infer<typeof ClaudeMemProgress>;

export const ClaudeMemImportRequest = z.union([
	z.strictObject({ v: z.literal(1), found: ClaudeMemFound }),
	z
		.strictObject({
			v: z.literal(1),
			/** The folder these are of; or `name`, never both. */
			localId: MemoryLocalId.optional(),
			/** As with rows: the `yesAt` of the folder's answer in force. */
			yesAt: At.optional(),
			/** A claude-mem project without a folder, as `wanted.names` has it. */
			name: MemoryName.optional(),
			notes: z
				.array(ClaudeMemNoteInput)
				.max(MEMORY_CLAUDE_MEM_ITEMS_MAX)
				.optional(),
			summaries: z
				.array(ClaudeMemSummaryInput)
				.max(MEMORY_CLAUDE_MEM_ITEMS_MAX)
				.optional(),
			progress: ClaudeMemProgress,
		})
		.refine((r) => (r.localId === undefined) !== (r.name === undefined))
		.refine(
			(r) =>
				(r.notes?.length ?? 0) + (r.summaries?.length ?? 0) <=
				MEMORY_CLAUDE_MEM_ITEMS_MAX,
		),
]);
export type ClaudeMemImportRequest = z.infer<typeof ClaudeMemImportRequest>;

/** The owner wants the import: of every folder answered Yes, and of these claude-mem projects without one. */
export const ClaudeMemWanted = HelloReply.shape.claudeMem.unwrap();
export type ClaudeMemWanted = z.infer<typeof ClaudeMemWanted>;

export const ClaudeMemImportReply = z.union([
	/** To `found`. Null: the owner has not asked for an import. */
	z.strictObject({ wanted: ClaudeMemWanted.nullable() }),
	/**
	 * The batch is done with. `deleted`: the owner deleted it, or its conversation. `old`: older than neod keeps.
	 * `refused`: nothing a note may say, or over the limit of one computer.
	 */
	z.strictObject({
		stored: Count,
		known: Count,
		deleted: Count,
		old: Count,
		refused: Count,
	}),
	/** This folder or name is not taken: not answered Yes (`answer`), or the name has no project. Leave it, go on. */
	MemoryStop,
	/** The owner stopped the import of this computer, or never asked: send no more. */
	z.strictObject({ off: z.literal(true) }),
]);
export type ClaudeMemImportReply = z.infer<typeof ClaudeMemImportReply>;

// ------------------------------------------------------------------------------------------------------------- the screens

/** What neod counted of one computer's import since the owner last started it. */
export const MemoryClaudeMemProgress = z.strictObject({
	...ClaudeMemProgress.shape,
	added: Count,
	known: Count,
	deleted: Count,
	old: Count,
	refused: Count,
	at: At,
});
export type MemoryClaudeMemProgress = z.infer<typeof MemoryClaudeMemProgress>;

export const MemoryClaudeMem = z.strictObject({
	computers: z.array(
		z.strictObject({
			device: MemoryId,
			/** As the computer last said; null: it never said (its plugin found no claude-mem, or is older). */
			found: ClaudeMemFound.nullable(),
			/** The import is switched on. */
			on: z.boolean(),
			/** The owner asked to see the names of the projects without a folder. */
			showNames: z.boolean(),
			/** Claude-mem projects without a folder that the owner gave a project. */
			names: z.array(z.strictObject({ name: MemoryName, project: MemoryId })),
			/** Folders answered Yes that the owner left out. */
			skip: z.array(MemoryLocalId),
			/** The folders this computer has answered or asked about, with the project neod keeps each in. */
			folders: z.array(
				z.strictObject({
					localId: MemoryLocalId,
					project: MemoryId,
					answer: MemoryAnswer.nullable(),
				}),
			),
			progress: MemoryClaudeMemProgress.nullable(),
		}),
	),
	/** What neod holds of claude-mem, by project. */
	imported: z.array(
		z.strictObject({ project: MemoryId, notes: Count, summaries: Count }),
	),
});
export type MemoryClaudeMem = z.infer<typeof MemoryClaudeMem>;

export const MemoryClaudeMemStart = z.strictObject({
	device: MemoryId,
	/** `project` null: a project of its own, named as claude-mem names it. */
	names: z
		.array(z.strictObject({ name: MemoryName, project: MemoryId.nullable() }))
		.max(MEMORY_CLAUDE_MEM_PROJECTS_MAX),
	/** Folders answered Yes that the owner unticked: nothing of them is imported. */
	skip: z.array(MemoryLocalId).max(MEMORY_CLAUDE_MEM_PROJECTS_MAX).optional(),
});
export type MemoryClaudeMemStart = z.infer<typeof MemoryClaudeMemStart>;

/** What drawing facts from the imported notes would read and cost; asking this sends nothing. */
export const MemoryImportedDraw = z.strictObject({
	/** Draw facts is switched on. */
	on: z.boolean(),
	/** neod has a key for Anthropic. */
	key: z.boolean(),
	/** A run the owner asked for is under way. */
	running: z.boolean(),
	/** The last run gave up after failures. */
	failed: z.boolean(),
	/** The month's limit holds the run back. */
	overLimit: z.boolean(),
	/** Not read yet, of projects whose strictest answer allows it. */
	notes: Count,
	summaries: Count,
	/** Not read yet and left alone: no folder of their project is answered Yes, or it is under No. */
	kept: Count,
	/** For those, an estimate; 0 while a run is under way. */
	estimatedUsd: z.number().nonnegative(),
	/** What is left of this month's limit. */
	leftUsd: z.number().nonnegative(),
	/** Facts neod holds that it drew from imported notes. */
	facts: Count,
	/** For `drawFacts`: what is imported after this moment is not part of the run. */
	at: At,
});
export type MemoryImportedDraw = z.infer<typeof MemoryImportedDraw>;
