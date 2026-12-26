import { mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import type { StreamSetup } from "../browse/stream.js";
import { tarEntries } from "../browse/tar-zip.js";
import { runOfTags } from "../cleanup.js";
import {
	type ResticSetup,
	resticFailure,
	resticRun,
	resticSnapshots,
	type Snapshot,
} from "../docker/restic.js";
import { streamDiskFromRestic, streamDiskToRestic } from "../vm-stream.js";
import { MEMORY_MOUNT, RESTORED_TREE, SELF_TREE } from "./paths.js";

// Memory's conversations on a NAS are read by neod itself, not by the backup's container: that one reads as root, which a
// NAS may refuse, and a folder it cannot read would fail the whole backup. They go as one archive straight into the repository,
// so that nothing of them is written to neod's own disk. restic takes such a stream as a snapshot of its own: neod's snapshot
// says with a tag that there is one, and that one names its run. (Sealed files, as they are stored.)

/** The archive inside its snapshot. */
export const CONVERSATIONS_FILE = "conversations.tar";
/** On the archive's snapshot, with `of:<run>`. Not `item:neo`: it is no backup of neod by itself. */
const PART_TAG = "part:conversations";
const ofRun = (runId: string): string => `of:${runId}`;
/** On neod's snapshot: its conversations are in an archive of their own. */
export const APART_TAG = "conversations:apart";
/** On neod's snapshot: it has a part of them only. */
export const SOME_TAG = "conversations:some";

/** Whether a backup of neod has all the conversations there were. */
export const holdsConversations = (snap: Snapshot): boolean =>
	!snap.tags.includes(SOME_TAG) &&
	(snap.tags.includes(APART_TAG) ||
		snap.paths.includes(`${SELF_TREE}/${MEMORY_MOUNT}`));

interface Stored {
	path: string;
	size: number;
	mtime: number;
}

const gone = (error: unknown) =>
	(error as NodeJS.ErrnoException).code === "ENOENT";
const exists = (path: string): Promise<boolean> =>
	stat(path).then(
		() => true,
		() => false,
	);

/** The files below a folder that neod can open; `unread`: there are others. Null: the folder itself cannot be read. */
async function filesIn(
	from: string,
	signal: AbortSignal,
): Promise<{ files: Stored[]; unread: boolean } | null> {
	const files: Stored[] = [];
	let unread = false;
	const walk = async (below: string): Promise<void> => {
		signal.throwIfAborted();
		for (const entry of await readdir(join(from, below), {
			withFileTypes: true,
		})) {
			const path = join(below, entry.name);
			try {
				if (entry.isDirectory()) await walk(path);
				else if (entry.isFile()) {
					const file = await open(join(from, path));
					try {
						const { size, mtimeMs } = await file.stat();
						files.push({ path, size, mtime: Math.floor(mtimeMs / 1000) });
					} finally {
						await file.close();
					}
				}
			} catch (error) {
				signal.throwIfAborted();
				// what goes meanwhile was deleted, and is not missed
				if (!gone(error)) unread = true;
			}
		}
	};
	try {
		await walk("");
	} catch {
		signal.throwIfAborted();
		return null;
	}
	return { files, unread };
}

const BLOCK = 512;
const padding = (size: number): number => (BLOCK - (size % BLOCK)) % BLOCK;

/** A tar's header; a name over 100 bytes goes before it in one of its own, as GNU tar does. */
function header(name: string, size: number, mtime: number, flag = "0"): Buffer {
	const long = Buffer.from(`${name}\0`);
	const before =
		long.length > 101
			? [
					header("././@LongLink", long.length, 0, "L"),
					long,
					Buffer.alloc(padding(long.length)),
				]
			: [];
	const head = Buffer.alloc(BLOCK);
	const octal = (value: number, at: number, digits: number) =>
		head.write(`${value.toString(8).padStart(digits, "0")}\0`, at);
	long.copy(head, 0, 0, Math.min(100, long.length));
	octal(0o600, 100, 7);
	octal(0, 108, 7);
	octal(0, 116, 7);
	octal(size, 124, 11);
	octal(mtime, 136, 11);
	head.write("        ", 148);
	head.write(flag, 156);
	head.write("ustar\0", 257);
	head.write("00", 263);
	const sum = head.reduce((total, byte) => total + byte, 0);
	head.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
	return Buffer.concat([...before, head]);
}

const headerOf = (file: Stored) => header(file.path, file.size, file.mtime);

/** The archive of these files: exactly `bytes` long, or an error (a file that went or shrank while it was read). */
function archive(
	from: string,
	files: readonly Stored[],
	mark: string,
): { bytes: number; stream: Readable } {
	const bytes = files.reduce(
		(sum, file) => sum + headerOf(file).length + file.size + padding(file.size),
		2 * BLOCK,
	);
	const parts = async function* () {
		for (const file of files) {
			yield headerOf(file);
			const handle = await open(join(from, file.path));
			try {
				for (let at = 0; at < file.size; ) {
					const piece = Buffer.alloc(Math.min(1 << 20, file.size - at));
					const { bytesRead } = await handle.read(piece, 0, piece.length, at);
					if (bytesRead === 0) throw new Error("a file became shorter");
					yield piece.subarray(0, bytesRead);
					at += bytesRead;
				}
			} finally {
				await handle.close();
			}
			yield Buffer.alloc(padding(file.size));
		}
		// a share that went may leave an empty folder that looks the same
		if (!(await exists(mark))) throw new Error("the share is gone");
		yield Buffer.alloc(2 * BLOCK);
	};
	return { bytes, stream: Readable.from(parts(), { objectMode: false }) };
}

/** A conversation may be stored or deleted while they are read; then they are read anew, this often. */
const TRIES = 3;

/**
 * Streams the conversations of a share into the repository. "some": neod could not read all of them; "none": there is no
 * archive of this run. Only a stopped run throws: the rest of the backup goes on without them.
 */
export async function backUpConversations(o: {
	setup: StreamSetup;
	from: string;
	/** A file that must be there for the folder to be them. */
	mark: string;
	runId: string;
	signal: AbortSignal;
	log: (line: string) => void;
}): Promise<"all" | "some" | "none"> {
	for (let n = 0; n < TRIES; n++) {
		if (!(await exists(o.mark))) return "none";
		const found = await filesIn(o.from, o.signal);
		if (!found) return "none";
		try {
			await streamDiskToRestic({
				setup: o.setup,
				source: archive(o.from, found.files, o.mark),
				filename: CONVERSATIONS_FILE,
				tags: [PART_TAG, ofRun(o.runId)],
				signal: o.signal,
			});
			return found.unread ? "some" : "all";
		} catch (error) {
			o.signal.throwIfAborted();
			o.log(
				`the conversations of Memory: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return "none";
}

/** Forgets the archives whose backup of neod is not there any more; not when a backup started meanwhile (`going`). */
export async function cleanUpConversations(
	setup: ResticSetup,
	tag: string,
	signal: AbortSignal,
	going: () => boolean = () => false,
): Promise<void> {
	const archives = await resticSnapshots(setup, ["--tag", PART_TAG], {
		signal,
	});
	if (archives.length === 0) return;
	const kept = new Set(
		(await resticSnapshots(setup, ["--tag", tag], { signal })).flatMap(
			(snap) => {
				const run = runOfTags(snap.tags);
				return run === undefined ? [] : [ofRun(run)];
			},
		),
	);
	const drop = archives.filter((a) => !a.tags.some((t) => kept.has(t)));
	if (drop.length === 0 || going()) return;
	const done = await resticRun(setup, ["forget", ...drop.map((a) => a.id)], {
		signal,
	});
	if (done.code !== 0) throw new Error(resticFailure(done.lines, done.code));
}

/** A name in the archive that stays below the folder it is unpacked into. */
const isBelow = (name: string): boolean =>
	name !== "" &&
	!name.includes("\0") &&
	name.split("/").every((part) => part !== "" && part !== "." && part !== "..");

async function unpack(source: PassThrough, into: string): Promise<void> {
	for await (const entry of tarEntries(source)) {
		if (entry.type !== "file" || !isBelow(entry.name))
			throw new Error("the archive holds something that is no conversation");
		const path = join(into, entry.name);
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		const file = await open(path, "wx", 0o600);
		try {
			for await (const chunk of entry.body) await file.writeFile(chunk);
		} finally {
			await file.close();
		}
	}
}

/**
 * Puts the conversations of a restored backup (`<folder>/neo-self/...`) where the other backups have them. True: they are
 * there, or the backup says of itself that it has none. False: they could not be read; the rest of the backup is as it was.
 */
export async function restoreConversations(o: {
	setup: ResticSetup & StreamSetup;
	snapshot: Snapshot;
	folder: string;
	signal: AbortSignal;
	log: (line: string) => void;
}): Promise<boolean> {
	if (!o.snapshot.tags.includes(APART_TAG)) return true;
	const into = join(o.folder, RESTORED_TREE, MEMORY_MOUNT);
	const pipe = new PassThrough();
	try {
		const run = runOfTags(o.snapshot.tags);
		const [part] = await resticSnapshots(
			o.setup,
			["--tag", `${PART_TAG},${ofRun(run ?? "")}`],
			{ signal: o.signal },
		);
		if (!part) throw new Error("their part of the backup is not there");
		const unpacked = unpack(pipe, into).catch((error: unknown) => {
			pipe.destroy();
			throw error;
		});
		unpacked.catch(() => {});
		await streamDiskFromRestic({
			setup: o.setup,
			snapshotId: part.id,
			filename: CONVERSATIONS_FILE,
			sink: pipe,
			signal: o.signal,
		}).catch(async (error: unknown) => {
			// what stopped the unpacking says more than the broken pipe
			if (pipe.destroyed) await unpacked;
			throw error;
		});
		await unpacked;
		return true;
	} catch (error) {
		pipe.destroy();
		await rm(into, { recursive: true, force: true });
		o.signal.throwIfAborted();
		o.log(
			`the conversations of Memory: ${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
}
