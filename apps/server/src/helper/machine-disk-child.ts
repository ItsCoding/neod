import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
	type FileHandle,
	open,
	readFile,
	stat,
	statfs,
	unlink,
} from "node:fs/promises";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { deviceNumber, mountStateAt } from "./disk-child.js";

// Reads the disk file of a machine that lies in a folder neod does not keep, and copies it to a place it does. The helper starts it
// in a unit of its own (helper/machine-disk-fetch.ts) that can write to one folder: the place. The bytes are never interpreted here:
// what the file claims to be is judged by the server, on the copy.

const BLOCK = 4 * 1024 * 1024;
const EMPTY = Buffer.alloc(BLOCK);
/** The part of a qcow2 file its header is in, as far as neod's own images and qemu's defaults go. */
const HEAD = 64 * 1024;
const HOST_MOUNTS = "/proc/1/mountinfo";
/** How many blocks are written before the child looks whether its copy is still wanted. */
const LOOK_EVERY = 16;

const Path = z
	.string()
	.min(2)
	.max(4096)
	.regex(/^\//)
	.refine((p) => p.split("/").every((s) => s !== "." && s !== ".."))
	.refine((p) => !p.includes("\0"));

export const DiskFetchRequest = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("look"),
		path: Path,
		others: z.array(z.string().max(4096)),
		head: z.boolean(),
	}),
	z.strictObject({
		action: z.literal("copy"),
		path: Path,
		/** The files the other machines name: none of them may be this one under another name. */
		others: z.array(z.string().max(4096)),
		/** The new file. Its folder is there already. */
		to: Path,
		/** The data disk the new file lies on; null for the system disk. */
		mount: Path.nullable(),
	}),
]);
export type DiskFetchRequest = z.infer<typeof DiskFetchRequest>;

export const DISK_FETCH_REFUSALS = [
	"link",
	"missing",
	"not-a-file",
	"twin",
	"shared",
	"not-mounted",
	"exists",
	"no-room",
	"changed",
	"stopped",
] as const;
export const DiskFetchAnswer = z.union([
	z.strictObject({
		ok: z.literal(true),
		bytes: z.number().int().nonnegative(),
		allocatedBytes: z.number().int().nonnegative(),
		/** The state of the file (`lookOf`): before it was looked at, or after it was copied. */
		stamp: z.string().max(200),
		/** Look: the first bytes, base64. */
		head: z.string().max(100_000).optional(),
		/** Copy: of the whole file as it was read. */
		sha256: z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.optional(),
	}),
	z.strictObject({
		ok: z.literal(false),
		refusal: z.enum(DISK_FETCH_REFUSALS),
	}),
]);
export type DiskFetchAnswer = z.infer<typeof DiskFetchAnswer>;

export interface DiskFetchDeps {
	/** Whether the host has this device number mounted there and writable, and it is what this process reaches. */
	mounted: (path: string) => Promise<boolean>;
	freeBytes: (dir: string) => Promise<number>;
	/** Tests: called after each written block. */
	onBlock?: () => Promise<void>;
}

class Refused extends Error {
	constructor(readonly refusal: (typeof DISK_FETCH_REFUSALS)[number]) {
		super(refusal);
	}
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

/** Opens a file name by name from the root, so that no link is followed anywhere on the way. */
async function openPlain(path: string): Promise<FileHandle> {
	const names = path.split("/").filter(Boolean);
	const last = names.pop();
	if (last === undefined) throw new Refused("not-a-file");
	const step = async (at: FileHandle | null, name: string, flags: number) => {
		try {
			return await open(
				at ? `/proc/self/fd/${at.fd}/${name}` : name,
				constants.O_RDONLY | constants.O_NOFOLLOW | flags,
			);
		} catch (error) {
			const code = codeOf(error);
			if (code === "ELOOP" || code === "ENOTDIR") throw new Refused("link");
			if (code === "ENOENT") throw new Refused("missing");
			// a socket or a device without a driver
			if (code === "ENXIO" || code === "ENODEV")
				throw new Refused("not-a-file");
			throw error;
		}
	};
	let at = await step(null, "/", constants.O_DIRECTORY);
	try {
		for (const name of names) {
			const next = await step(at, name, constants.O_DIRECTORY);
			await at.close();
			at = next;
		}
		// a pipe or a device must not hold the open
		return await step(at, last, constants.O_NONBLOCK);
	} finally {
		await at.close();
	}
}

/** The opened file: a plain file with one name, which no other machine names. */
async function openSource(
	path: string,
	others: readonly string[],
): Promise<{ handle: FileHandle; bytes: number; allocatedBytes: number }> {
	const handle = await openPlain(path);
	try {
		const info = await handle.stat({ bigint: true });
		if (!info.isFile()) throw new Refused("not-a-file");
		if (info.nlink !== 1n) throw new Refused("twin");
		for (const other of others) {
			const same = await stat(other, { bigint: true }).catch(() => null);
			if (same && same.dev === info.dev && same.ino === info.ino)
				throw new Refused("shared");
		}
		return {
			handle,
			bytes: Number(info.size),
			allocatedBytes: Number(info.blocks) * 512,
		};
	} catch (error) {
		await handle.close();
		throw error;
	}
}

/** What tells that a file was written to: also when its size and time were put back. */
const lookOf = async (handle: FileHandle): Promise<string> => {
	const i = await handle.stat({ bigint: true });
	return [i.dev, i.ino, i.size, i.mtimeNs, i.ctimeNs, i.nlink].join(":");
};

async function look(
	request: Extract<DiskFetchRequest, { action: "look" }>,
): Promise<DiskFetchAnswer> {
	const source = await openSource(request.path, request.others);
	try {
		const stamp = await lookOf(source.handle);
		const head = Buffer.alloc(request.head ? HEAD : 0);
		const { bytesRead } = request.head
			? await source.handle.read(head, 0, head.length, 0)
			: { bytesRead: 0 };
		return {
			ok: true,
			bytes: source.bytes,
			allocatedBytes: source.allocatedBytes,
			stamp,
			...(request.head
				? { head: head.subarray(0, bytesRead).toString("base64") }
				: {}),
		};
	} finally {
		await source.handle.close();
	}
}

async function copy(
	request: Extract<DiskFetchRequest, { action: "copy" }>,
	deps: DiskFetchDeps,
): Promise<DiskFetchAnswer> {
	if (request.mount !== null && !(await deps.mounted(request.mount)))
		throw new Refused("not-mounted");
	const source = await openSource(request.path, request.others);
	try {
		const before = await lookOf(source.handle);
		// the folder is held open: the new file is made and removed in this one, whatever its path leads to later
		const dir = await open(
			dirname(request.to),
			constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
		);
		try {
			const to = `/proc/self/fd/${dir.fd}/${basename(request.to)}`;
			if ((await deps.freeBytes(dirname(request.to))) < source.allocatedBytes)
				throw new Refused("no-room");
			let target: FileHandle;
			try {
				target = await open(
					to,
					constants.O_WRONLY |
						constants.O_CREAT |
						constants.O_EXCL |
						constants.O_NOFOLLOW,
					// nobody but root can read it at any moment, as the disks libvirt makes
					0o600,
				);
			} catch (error) {
				if (codeOf(error) === "EEXIST") throw new Refused("exists");
				throw error;
			}
			try {
				const hash = createHash("sha256");
				const block = Buffer.allocUnsafe(BLOCK);
				let at = 0;
				let blocks = 0;
				for (;;) {
					const { bytesRead } = await source.handle.read(block, 0, BLOCK, at);
					if (bytesRead === 0) break;
					const data = block.subarray(0, bytesRead);
					hash.update(data);
					// an empty block is left out: the new file has a hole there, as a disk that is mostly empty should
					if (Buffer.compare(data, EMPTY.subarray(0, bytesRead)) !== 0) {
						let done = 0;
						while (done < bytesRead)
							done += (
								await target.write(data, done, bytesRead - done, at + done)
							).bytesWritten;
					}
					at += bytesRead;
					blocks += 1;
					await deps.onBlock?.();
					// the server took the unfinished copy away: nobody waits for it any more
					if (blocks % LOOK_EVERY === 0 && (await target.stat()).nlink === 0)
						throw new Refused("stopped");
				}
				await target.truncate(at);
				await target.sync();
				await dir.sync();
				if ((await target.stat()).nlink === 0) throw new Refused("stopped");
				if (at !== source.bytes || (await lookOf(source.handle)) !== before)
					throw new Refused("changed");
				return {
					ok: true,
					bytes: at,
					allocatedBytes: source.allocatedBytes,
					stamp: before,
					sha256: hash.digest("hex"),
				};
			} catch (error) {
				// one that was taken away already may have a new file of its name in its place, which is not this child's
				if ((await target.stat()).nlink > 0) await unlink(to).catch(() => {});
				if (["ENOSPC", "EDQUOT"].includes(codeOf(error) ?? ""))
					throw new Refused("no-room");
				throw error;
			} finally {
				await target.close();
			}
		} finally {
			await dir.close();
		}
	} finally {
		await source.handle.close();
	}
}

export async function runDiskFetch(
	request: DiskFetchRequest,
	deps: DiskFetchDeps,
): Promise<DiskFetchAnswer> {
	try {
		return request.action === "look"
			? await look(request)
			: await copy(request, deps);
	} catch (error) {
		if (error instanceof Refused) return { ok: false, refusal: error.refusal };
		throw error;
	}
}

export const realDiskFetchDeps = (): DiskFetchDeps => ({
	mounted: async (path) => {
		const state = mountStateAt(await readFile(HOST_MOUNTS, "utf8"), path);
		return (
			state.mounted &&
			!state.readOnly &&
			deviceNumber((await stat(path, { bigint: true })).dev) === state.device
		);
	},
	freeBytes: async (dir) => {
		const info = await statfs(dir);
		return info.bavail * info.bsize;
	},
});

async function main(): Promise<void> {
	const request = DiskFetchRequest.parse(JSON.parse(process.argv[2] ?? ""));
	process.stdout.write(
		JSON.stringify(await runDiskFetch(request, realDiskFetchDeps())),
	);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
	main().catch(() => process.exit(2));
