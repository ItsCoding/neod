// Where a path of the file system really leads, found by looking at one part after the other with `lstat` and `readlink`
// alone: no link is ever followed by the kernel, so a folder that must not be touched (a NAS share that does not answer) is
// seen coming and left alone. Node modules only: see protocol.ts.
import { lstat, readlink } from "node:fs/promises";
import { dirname, join } from "node:path/posix";

/**
 * How a walk ended: what is there (`dir`, `file`, `other`), or why it stopped. `avoided`: it leads into a folder that is
 * not to be touched. `silent`: the file system gave no answer in time.
 */
export type WalkEnd =
	"dir" | "file" | "other" | "missing" | "denied" | "avoided" | "silent";

export interface Walked {
	/** The path with the links resolved, as far as that could be told; the rest of it as written. */
	real: string;
	type: WalkEnd;
}

export interface WalkOptions {
	/** Where a path of this server is on disk (the mock host and the tests keep them below a folder). */
	disk: (path: string) => string;
	/** That folder; a link target that names it is read as the path below it. */
	root?: string;
	avoid: readonly string[];
	/** The longest one walk may take. */
	ms?: number;
}

const HOPS = 40;

/**
 * The longest one look may take before it counts as no answer. A share that is only waking up (an automount, the disks of
 * a NAS or of a USB drive spinning up) needs a few seconds.
 */
export const LOOK_MS = 5000;

/** `path` is `folder` or lies in it. */
export const isIn = (folder: string, path: string): boolean =>
	path === folder || path.startsWith(folder === "/" ? "/" : `${folder}/`);

export async function walk(
	path: string,
	{ disk, root, avoid, ms }: WalkOptions,
): Promise<Walked> {
	let done = "/";
	let rest = path.split("/").filter(Boolean);
	const stopped = (type: WalkEnd): Walked => ({
		real: join(done, ...rest),
		type,
	});
	const look = async (): Promise<Walked> => {
		let hops = 0;
		let type: WalkEnd = "dir";
		while (rest.length > 0) {
			const name = rest[0] as string;
			if (name === "." || name === "..") {
				if (name === "..") done = dirname(done);
				rest = rest.slice(1);
				type = "dir";
				continue;
			}
			const next = join(done, name);
			if (avoid.some((folder) => isIn(folder, next))) return stopped("avoided");
			try {
				const st = await lstat(disk(next));
				if (st.isSymbolicLink()) {
					if (++hops > HOPS) return stopped("other");
					let target = await readlink(disk(next));
					if (root !== undefined && isIn(root, target))
						target = target.slice(root.length) || "/";
					if (target.startsWith("/")) done = "/";
					rest = [...target.split("/").filter(Boolean), ...rest.slice(1)];
					type = "dir";
					continue;
				}
				type = st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				return stopped(
					code === "EACCES" || code === "EPERM"
						? "denied"
						: code === "ENOENT" || code === "ENOTDIR"
							? "missing"
							: "other",
				);
			}
			done = next;
			rest = rest.slice(1);
			if (rest.length > 0 && type !== "dir") return stopped("missing");
		}
		return { real: done, type };
	};
	if (ms === undefined) return look();
	return inTime(look(), ms, () => stopped("silent"));
}

/** `answer`, or `late()` when there is none after `ms`. The work itself cannot be stopped; it is left behind. */
export async function inTime<T>(
	answer: Promise<T>,
	ms: number,
	late: () => T,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			answer,
			new Promise<T>((resolve) => {
				timer = setTimeout(() => resolve(late()), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}
