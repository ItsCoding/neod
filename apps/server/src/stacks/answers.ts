import { constants, readFileSync } from "node:fs";
import { open, readdir, readlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BUILD_ANSWER_MS, counted } from "@neo/host";
import { isInside } from "./layout.js";

// Whether a folder answers at all, asked before anything looks at it in a way that would hold up neod: a share whose server
// is gone never answers (NFS `hard` mounts), and the thread that asked stays with it.

const ANSWER_MS = 5000;

export interface Asking {
	/** How long an answer may take (default 5 s), and the question itself (tests). */
	answerMs?: number;
	stat?: (path: string) => Promise<unknown>;
	/** Mounts, and paths outside any, that did not answer before: they are not asked again. */
	silent?: Set<string>;
	/** The mount points of this server (tests). */
	mounts?: readonly string[];
}

/**
 * The first of `paths` that a build needs and that does not answer. A sleeping NAS may need 10 to 20 s to wake its disks, so
 * the wait is 30 s, and the log says so.
 */
export async function silentForBuild(
	paths: readonly string[],
	log: (line: string) => void,
	o: Asking & { patientMs?: number } = {},
): Promise<string | null> {
	const slow = await firstSilent(paths, o);
	if (slow === null) return null;
	log(
		`${slow} does not answer yet (a sleeping disk needs a moment): waiting up to 30 seconds`,
	);
	return firstSilent(paths, {
		...o,
		silent: undefined,
		answerMs: o.patientMs ?? BUILD_ANSWER_MS,
	});
}

/** Looks that have not ended, by mount: a share whose server is gone holds one of neod's file threads, not one per question. */
const pending = new Map<string, Promise<void>>();

/** Opening asks the server of a share again, where looking alone may be answered from what the kernel remembers. */
async function openOnce(path: string): Promise<void> {
	const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	await handle.close();
}

/** Whether the file system answers about `path` at all; that nothing is there is an answer. */
function answers(key: string, path: string, o: Asking): Promise<boolean> {
	let look = pending.get(key);
	if (!look) {
		const ended = () => void pending.delete(key);
		look = counted((o.stat ?? openOnce)(path)).then(ended, ended);
		pending.set(key, look);
	}
	return new Promise((done) => {
		const timer = setTimeout(() => done(false), o.answerMs ?? ANSWER_MS);
		look.then(() => {
			clearTimeout(timer);
			done(true);
		});
	});
}

/** Where file systems are mounted below `/`; empty where the system does not say. */
function mountPoints(): string[] {
	try {
		return readFileSync("/proc/self/mounts", "utf8")
			.split("\n")
			.map((line) => line.split(" ")[1]?.replaceAll("\\040", " ") ?? "")
			.filter((path) => path.startsWith("/") && path !== "/");
	} catch {
		return [];
	}
}

/** The first of `paths` that does not answer. After one without an answer, its mount is not asked again. */
export async function firstSilent(
	paths: readonly string[],
	o: Asking = {},
): Promise<string | null> {
	const mounts = paths.length > 0 ? (o.mounts ?? mountPoints()) : [];
	for (const path of paths) {
		const [mount] = mounts
			.filter((m) => isInside(m, path))
			.sort((a, b) => b.length - a.length);
		const key = mount ?? path;
		if (o.silent?.has(key)) return path;
		if (!(await answers(key, path, o))) {
			o.silent?.add(key);
			return path;
		}
	}
	return null;
}

/**
 * The links below `folder` that lead out of it, by where they point; nothing they point at is looked at. The first `max`
 * entries, those at the top first. Null when the folder does not let itself be listed in time (a share mounted inside it).
 */
export function linksOut(
	folder: string,
	o: Pick<Asking, "answerMs"> = {},
	max = 5000,
): Promise<string[] | null> {
	const walk = async () => {
		const out: string[] = [];
		const queue = [folder];
		let seen = 0;
		for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
			const entries = await readdir(dir, { withFileTypes: true }).catch(
				() => [],
			);
			for (const entry of entries) {
				if (++seen > max) return out;
				const path = join(dir, entry.name);
				if (entry.isDirectory()) queue.push(path);
				if (!entry.isSymbolicLink()) continue;
				const to = await readlink(path).catch(() => null);
				if (to === null) continue;
				const target = resolve(dir, to);
				if (!isInside(folder, target)) out.push(target);
			}
		}
		return out;
	};
	return new Promise((done) => {
		const timer = setTimeout(() => done(null), o.answerMs ?? ANSWER_MS);
		void counted(walk()).then((out) => {
			clearTimeout(timer);
			done(out);
		});
	});
}
