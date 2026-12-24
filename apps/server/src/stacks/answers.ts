import { readFileSync } from "node:fs";
import { readdir, readlink, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BUILD_ANSWER_MS, counted } from "@neo/host";
import { NeoError } from "@neo/shared";
import { isInside } from "./layout.js";

// Whether a folder answers at all, asked before anything looks at it in a way that would hold up neod: a share whose server
// is gone never answers (NFS `hard` mounts), and the thread that asked stays with it.

const ANSWER_MS = 5000;

export interface Asking {
	/** How long an answer may take (default 5 s), and the question itself (tests). */
	answerMs?: number;
	stat?: (path: string) => Promise<unknown>;
	/** Shares, and paths outside any, that did not answer before: they are not asked again. */
	silent?: Set<string>;
	/** The mount points of the shares of this server (tests). */
	mounts?: readonly string[];
}

export interface Mount {
	at: string;
	place: string;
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

/** A look that has not ended: it holds one of neod's file threads until it does. */
interface Look {
	place: string;
	since: number;
	done: Promise<void>;
}

/** After this a path is asked again: a look whose mount was taken away may never end. */
const FORGET_MS = 5 * 60_000;
/** Looks that may be under way at one share (or one path of a local disk), and in all: neod has 16 file threads. */
const PER_PLACE = 4;
const MAX_OPEN = 12;

/** Every look that has not ended, the forgotten ones too. */
const open = new Set<Look>();
/** The look of a path that further questions about it join. */
const newest = new Map<string, Look>();

/**
 * Asks the file system about `path`. A share's server is asked every time (`statfs`), where looking at a file or folder may
 * be answered from what the kernel remembers.
 */
const askOnce = (path: string): Promise<unknown> => statfs(path);

function start(path: string, place: string, o: Asking): void {
	const look = { place, since: Date.now() } as Look;
	const ended = () => {
		open.delete(look);
		if (newest.get(path) === look) newest.delete(path);
	};
	look.done = counted((o.stat ?? askOnce)(path)).then(ended, ended);
	open.add(look);
	newest.set(path, look);
}

/** Whether the file system answers about `path` at all; that nothing is there is an answer. */
async function answers(
	path: string,
	place: string,
	o: Asking,
): Promise<boolean> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<false>((done) => {
		timer = setTimeout(() => done(false), o.answerMs ?? ANSWER_MS);
	});
	/** True once one of `looks` has ended, false when the time is up. */
	const one = (looks: Look[]) =>
		Promise.race([late, ...looks.map((l) => l.done.then(() => true))]);
	try {
		for (;;) {
			const known = newest.get(path);
			if (known && Date.now() - known.since < FORGET_MS)
				return await one([known]);
			const here = [...open].filter((look) => look.place === place);
			const full =
				here.length >= PER_PLACE
					? here
					: open.size >= MAX_OPEN
						? [...open]
						: null;
			if (!full) start(path, place, o);
			// no further look until one of these has ended
			else if (!(await one(full))) return false;
		}
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The mounts of a `/proc/self/mountinfo` text whose server or device can go away: shares, automounts, FUSE. A local mount
 * (neod's own bind of the stacks folder is one) is none: what lies on it is asked path by path. The place carries the mount's
 * number, so a share that is mounted again starts afresh.
 */
export function shareMounts(table: string): Mount[] {
	return table.split("\n").flatMap((line) => {
		const fields = line.split(" ");
		const at = fields[4]?.replaceAll("\\040", " ");
		const type = fields[fields.indexOf("-") + 1] ?? "";
		return at && at !== "/" && /^(nfs|cifs|smb|autofs|fuse|9p|ceph)/.test(type)
			? [{ at, place: `${fields[0]}:${at}` }]
			: [];
	});
}

function mountTable(): Mount[] {
	try {
		return shareMounts(readFileSync("/proc/self/mountinfo", "utf8"));
	} catch {
		return [];
	}
}

/** The first of `paths` that does not answer. A share that did not is not asked again (`silent`). */
export async function firstSilent(
	paths: readonly string[],
	o: Asking = {},
): Promise<string | null> {
	if (paths.length === 0) return null;
	const mounts = o.mounts?.map((at) => ({ at, place: at })) ?? mountTable();
	for (const path of paths) {
		// the deepest, and of two on one folder the upper one, which is listed later
		let mount: Mount | undefined;
		for (const m of mounts)
			if (isInside(m.at, path) && m.at.length >= (mount?.at.length ?? 0))
				mount = m;
		const place = mount?.place ?? path;
		if (o.silent?.has(place)) return path;
		if (!(await answers(path, place, o))) {
			o.silent?.add(place);
			return path;
		}
	}
	return null;
}

/** The sentence for a folder that does not answer. It is not a folder that is not there. */
export const noAnswer = (path: string, seconds: 5 | 30): string =>
	`${path} did not answer within ${seconds} seconds (is the server of that share reachable?). Try again.`;

/**
 * Throws where one of `paths` does not answer, before anything looks at it in a way that would hold up neod or take it for
 * missing. `patient` waits as long as a sleeping disk may need.
 */
export async function mustAnswer(
	paths: readonly string[],
	o: Asking & { patient?: boolean; patientMs?: number } = {},
): Promise<void> {
	const silent = o.patient
		? await silentForBuild(paths, () => {}, o)
		: await firstSilent(paths, o);
	if (silent !== null)
		throw new NeoError("UNAVAILABLE", noAnswer(silent, o.patient ? 30 : 5));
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
