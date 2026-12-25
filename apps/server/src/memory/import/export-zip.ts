import { type FileHandle, open } from "node:fs/promises";
import {
	entryStream,
	readCentralDirectory,
	type UnzipEntry,
	UnzipError,
	type UnzipLimits,
} from "../../files/unzip.js";
import { Refused } from "./chat.js";

// The export's ZIP: the files that hold the conversations, read as streams, and nothing else of it. The reader is the one of
// the file browser's "Extract": it refuses encryption, names that lead outside, two entries of one name, sizes that lie and
// entries packed too tightly. Nothing is ever written to disk from it.

export const EXPORT_LIMITS: UnzipLimits = {
	maxEntries: 200_000,
	// declared, of all entries: an export with its pictures; only the conversations are unpacked
	maxBytes: 64 * 1024 ** 3,
	maxDepth: 32,
	ratioMax: 200,
	ratioFloorBytes: 32 * 1024 ** 2,
};
/** The most the conversation files may unpack to. */
export const CONVERSATIONS_MAX = 4 * 1024 ** 3;

const WHOLE = "conversations.json";
const SHARD = /^conversations-(\d{1,6})\.json$/;
const NOTHING = "Nothing was imported.";

const refused = (sentence: string) => new Refused(`${sentence} ${NOTHING}`);

/** Errors of the ZIP reader are plain sentences without a name from the archive. */
export const asRefused = (error: unknown): unknown =>
	error instanceof UnzipError ? refused(`${error.message}.`) : error;

/** The conversation files among the entries, in their order. */
export function conversationEntries(entries: UnzipEntry[]): UnzipEntry[] {
	const found = entries.flatMap((entry) => {
		if (entry.macosMetadata) return [];
		const slash = entry.name.lastIndexOf("/");
		const name = entry.name.slice(slash + 1);
		const shard = SHARD.exec(name);
		if (name !== WHOLE && !shard) return [];
		if (entry.kind !== "file")
			throw refused("The conversations in this ZIP are not a plain file.");
		return [
			{
				entry,
				folder: entry.name.slice(0, slash + 1),
				number: shard ? Number(shard[1]) : null,
			},
		];
	});
	if (found.length === 0)
		throw refused(
			"This ZIP holds no conversations.json, so it is not an export of ChatGPT or Claude.",
		);
	// an export zipped anew has one folder around it; more than that is not an export
	const folders = new Set(found.map((f) => f.folder));
	const [folder] = folders;
	const whole = found.filter((f) => f.number === null).length;
	if (
		folders.size > 1 ||
		(folder as string).split("/").length > 2 ||
		(whole > 0 && found.length > 1)
	)
		throw refused("This ZIP holds more than one set of conversations.");
	const sorted = found.sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
	const first = sorted[0]?.number;
	if (
		first != null &&
		(first > 1 || sorted.some((f, i) => f.number !== first + i))
	)
		throw refused("A part of the conversations is missing from this ZIP.");
	if (sorted.reduce((sum, f) => sum + f.entry.size, 0) > CONVERSATIONS_MAX)
		throw refused("The conversations in this ZIP are too large to read.");
	return sorted.map((f) => f.entry);
}

export interface OpenExport {
	entries: UnzipEntry[];
	/** The bytes of one of the entries. */
	stream(entry: UnzipEntry): AsyncIterable<Buffer>;
	close(): Promise<void>;
}

export async function openExport(path: string): Promise<OpenExport> {
	const handle: FileHandle = await open(path, "r");
	try {
		const { size } = await handle.stat();
		const entries = conversationEntries(
			await readCentralDirectory(handle, size, EXPORT_LIMITS),
		);
		return {
			entries,
			async *stream(entry) {
				try {
					yield* entryStream(handle, entry) as AsyncIterable<Buffer>;
				} catch (error) {
					throw asRefused(error);
				}
			},
			close: () => handle.close(),
		};
	} catch (error) {
		await handle.close();
		throw asRefused(error);
	}
}
