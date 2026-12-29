import { constants } from "node:fs";
import { type FileHandle, open, readlink, realpath } from "node:fs/promises";
import { join } from "node:path";
import { NeoError } from "@neo/shared";

// The images of a share are written by whoever may write to the share, and libvirt opens a volume as root and follows links. So before
// libvirt or QEMU is told to open an image, neod looks at the file itself: it must be an ordinary file, and neither it nor a folder
// above it may be a link. The look opens the file without following a link and compares where the open file really lies with where it
// should lie; the bytes of an image on a share are then read by neod from that same open file, so nothing can be put in its place
// between the look and the read.

/** Linux: a handle that stands for the file and needs no right to read it. Node has no name for it. */
const O_PATH = 0o10000000;
/** A share that does not answer must not hold up more than the request that asked. */
const ANSWER_MS = 15_000;
const CHUNK = 1024 * 1024;
const EMPTY = Buffer.alloc(CHUNK);

export interface ImageFiles {
	/** Whether the entry is a link or lies below one; false too when that cannot be seen. */
	isLink(dir: string, name: string): Promise<boolean>;
	/** Refuses what is not an ordinary file in exactly this folder. Answers which file it is, to notice a swap later. */
	look(dir: string, name: string): Promise<string>;
	/** Opens the file that was looked at for reading. The caller closes it. */
	open(
		dir: string,
		name: string,
	): Promise<{ handle: FileHandle; bytes: number }>;
}

/** Where images are looked at, and by what; a test brings its own. */
export interface ImagePlaces {
	files?: ImageFiles;
	/** The folder of the library (`neo-iso`). */
	libraryDir?: string;
}

class LinkedImage extends NeoError {
	constructor(name: string) {
		super(
			"INVALID",
			`${name} is a link, or lies in a folder that is one. neod does not follow links to images: put the file itself there.`,
		);
	}
}
const linked = (name: string): NeoError => new LinkedImage(name);

/** Whether an image was refused because a link was seen, and not because something could not be told. */
export const isLinkRefusal = (error: unknown): boolean =>
	error instanceof LinkedImage;

function failure(error: unknown, name: string, reading: boolean): NeoError {
	if (error instanceof NeoError) return error;
	const code = (error as NodeJS.ErrnoException).code;
	if (code === "ELOOP") return linked(name);
	if (code === "ENOENT" || code === "ENOTDIR")
		return new NeoError("NOT_FOUND", `There is no image named ${name}`);
	if (code === "EACCES" || code === "EPERM")
		return new NeoError(
			"UNAVAILABLE",
			reading
				? `neod is not allowed to read ${name}. Let every user of the share read the file.`
				: `neod is not allowed to look into the folder of ${name}`,
		);
	return new NeoError("UNAVAILABLE", `${name} could not be opened`);
}

/** Ends the wait, not the call: what still arrives afterwards is closed. */
function answered<T>(work: Promise<T>, late: (value: T) => void): Promise<T> {
	return new Promise((resolve, reject) => {
		let over = false;
		const timer = setTimeout(() => {
			over = true;
			reject(new NeoError("UNAVAILABLE", "The share does not answer"));
		}, ANSWER_MS);
		work.then(
			(value) => {
				clearTimeout(timer);
				if (over) late(value);
				else resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

const shut = (handle: FileHandle): void => {
	handle.close().catch(() => {});
};

/** A handle of the very file `<dir>/<name>`, which cannot be read through yet. */
async function standFor(
	dir: string,
	name: string,
): Promise<{ handle: FileHandle; id: string }> {
	const path = join(dir, name);
	const handle = await open(path, O_PATH | constants.O_NOFOLLOW);
	try {
		const info = await handle.stat({ bigint: true });
		// O_PATH opens a link itself instead of failing
		if (info.isSymbolicLink()) throw linked(name);
		// a link further up shows in where the file really lies; a file that was moved or deleted meanwhile lies elsewhere too
		if ((await readlink(`/proc/self/fd/${handle.fd}`)) !== path) {
			if ((await realpath(path)) !== path) throw linked(name);
			throw new NeoError(
				"UNAVAILABLE",
				`${name} was changed while neod looked at it. Try again.`,
			);
		}
		if (!info.isFile())
			throw new NeoError("INVALID", `${name} is not an ordinary file`);
		return { handle, id: `${info.dev}:${info.ino}` };
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

export const imageFiles: ImageFiles = {
	async isLink(dir, name) {
		try {
			await imageFiles.look(dir, name);
			return false;
		} catch (error) {
			return (
				error instanceof NeoError && error.message === linked(name).message
			);
		}
	},

	async look(dir, name) {
		try {
			const { handle, id } = await answered(standFor(dir, name), (r) =>
				shut(r.handle),
			);
			await handle.close();
			return id;
		} catch (error) {
			throw failure(error, name, false);
		}
	},

	async open(dir, name) {
		const opening = (async () => {
			const { handle: stand } = await standFor(dir, name);
			try {
				const handle = await open(
					`/proc/self/fd/${stand.fd}`,
					constants.O_RDONLY | constants.O_NONBLOCK,
				);
				try {
					return { handle, bytes: (await handle.stat()).size };
				} catch (error) {
					await handle.close().catch(() => {});
					throw error;
				}
			} finally {
				await stand.close().catch(() => {});
			}
		})();
		try {
			return await answered(opening, (r) => shut(r.handle));
		} catch (error) {
			throw failure(error, name, true);
		}
	},
};

/** Copies an open image into a new file of neod, with holes where it is empty. */
export async function copyOut(from: FileHandle, file: string): Promise<void> {
	const out = await open(file, "w", 0o600);
	try {
		const buffer = Buffer.alloc(CHUNK);
		let at = 0;
		for (;;) {
			const { bytesRead } = await from.read(buffer, 0, CHUNK, at);
			if (bytesRead === 0) break;
			const part = buffer.subarray(0, bytesRead);
			if (!part.equals(EMPTY.subarray(0, bytesRead))) {
				let done = 0;
				while (done < bytesRead)
					done += (await out.write(part, done, bytesRead - done, at + done))
						.bytesWritten;
			}
			at += bytesRead;
		}
		await out.truncate(at);
	} finally {
		await out.close();
	}
}
