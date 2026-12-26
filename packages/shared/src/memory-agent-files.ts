import { z } from "zod";
import { MemoryId } from "./memory.js";

// Memory: the shared folder "Agent files" (`~/Agent files` of the login user), as the Memory app sees it. A file's name and
// content are text of others: shown as plain text, never as HTML.

const At = z.number().int().nonnegative();
const Count = z.number().int().nonnegative();

export const MemoryAgentFileName = z.string().min(1).max(200);

export const MemoryAgentFile = z.strictObject({
	name: MemoryAgentFileName,
	size: Count,
	at: At,
	/** Who wrote it last through neod; null: it was put there otherwise. */
	by: z.enum(["assistant", "computer", "owner"]).nullable(),
	computer: z.string().nullable(),
	project: z.string().nullable(),
	/** The project it came from: two may have one name. */
	projectId: MemoryId.nullable(),
	session: z.strictObject({ id: MemoryId, title: z.string() }).nullable(),
	changedOutside: z.boolean(),
});
export type MemoryAgentFile = z.infer<typeof MemoryAgentFile>;

export const MemoryAgentFolder = z.strictObject({
	/** False where neod has no login user's files to work with. */
	available: z.boolean(),
	/** `Agent files` in the home folder is a file or a link. */
	blocked: z.boolean(),
	/** Where the folder is, for a link into Files; null when there is no such folder to open. */
	path: z.string().nullable(),
	files: z.array(MemoryAgentFile).max(1000),
	bytes: Count,
	/** A folder backup of the owner's holds the folder. */
	backedUp: z.boolean(),
});
export type MemoryAgentFolder = z.infer<typeof MemoryAgentFolder>;

export const MemoryAgentContent = z.union([
	z.strictObject({ text: z.string(), next: Count.optional() }),
	z.strictObject({ binary: z.literal(true) }),
	z.strictObject({ tooLarge: z.literal(true) }),
]);
export type MemoryAgentContent = z.infer<typeof MemoryAgentContent>;

export const MemoryAgentVersionId = z.uuid();

/** What a file held before it was written over; `by` null: it had been put there outside neod. */
export const MemoryAgentVersion = z.strictObject({
	id: MemoryAgentVersionId,
	by: z.enum(["assistant", "computer", "owner"]).nullable(),
	computer: z.string().nullable(),
	/** When it was written. */
	at: At,
	size: Count,
});
export const MemoryAgentVersions = z.array(MemoryAgentVersion).max(10);
export type MemoryAgentVersions = z.infer<typeof MemoryAgentVersions>;

export const MemoryAgentRights = z.strictObject({
	/** The Assistant may read and write. */
	assistant: z.boolean(),
	computers: z
		.array(
			z.strictObject({ id: MemoryId, name: z.string(), allowed: z.boolean() }),
		)
		.max(1000),
});
export type MemoryAgentRights = z.infer<typeof MemoryAgentRights>;
