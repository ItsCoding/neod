import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readTextOrNull } from "./compose-file.js";
import type { StackLayout } from "./layout.js";

/**
 * I4: the state files of a deploy switch as a set. A deploy writes every new file beside the old one (`*.next`), makes them
 * durable, writes the marker `apply.commit` (which names the job and holds the hash of every file of the set), then
 * renames them one by one, then removes the marker. At the start of every deploy and every action on the stack, and once for
 * every stack when neod starts, `recoverApplyState` finishes the renames when the marker is there; a kill can therefore leave
 * only the old set (no marker: nothing was renamed yet) or the new set (marker: the renames are finished first), never a mix.
 *
 * What the set holds: `override.yaml`, `frozen.json`, `frozen.env`, `deployed.yaml`, `deployed-override.yaml` and, for a git
 * stack, `running.commit`. `stack.env` and `secrets.env` are not part of it: both the old and the new set read them in place.
 */

/** Where the work stands, told to a test that wants to cut it off ("kill the job here"). Production passes nothing. */
export type KillPoint = (point: string) => void;

/**
 * The marker is tied to the files it promotes: it holds the sha256 of every `*.next` file of the set. A file that is in the
 * set is renamed only while it still has that hash, and a marker whose files do not match (another job, or a neod from
 * before the marker, wrote its own `*.next` files over them) promotes nothing and deletes nothing. A set without
 * `deployed` is one whose merged view could not be made: the old merged text goes with the old set.
 *
 * Versions: a later neod keeps `v: 1` and only adds optional fields (zod drops keys it does not know). A marker with a
 * higher `v` is one this neod cannot judge: it is left alone and the job is refused (`NewerMarkerError`).
 */
const SET_KEYS = [
	"deployedOverride",
	"deployed",
	"frozenEnv",
	"frozen",
	"override",
	"runningCommit",
] as const;
type SetKey = (typeof SET_KEYS)[number];

const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const Marker = z.object({
	v: z.literal(1),
	job: z.string().max(100),
	files: z.object({
		deployedOverride: Hash.optional(),
		deployed: Hash.optional(),
		frozenEnv: Hash.optional(),
		frozen: Hash.optional(),
		override: Hash.optional(),
		runningCommit: Hash.optional(),
	}),
});
type Marker = z.infer<typeof Marker>;

export const markerPath = (layout: StackLayout): string =>
	join(layout.neoDir, "apply.commit");

/** The marker is from a newer neod than this one: it is not touched, and no job of the stack may run on its files. */
export class NewerMarkerError extends Error {
	constructor() {
		super(
			"The files of this stack were left by a newer neod; update neod first.",
		);
		this.name = "NewerMarkerError";
	}
}

const nextOf = (layout: StackLayout, key: SetKey): string =>
	({
		deployedOverride: layout.deployedOverrideNext,
		deployed: layout.deployedNext,
		frozenEnv: layout.frozenEnvNext,
		frozen: layout.frozenNext,
		override: layout.overrideNext,
		runningCommit: layout.runningCommitNext,
	})[key];

const finalOf = (layout: StackLayout, key: SetKey): string =>
	({
		deployedOverride: layout.deployedOverride,
		deployed: layout.deployed,
		frozenEnv: layout.frozenEnv,
		frozen: layout.frozen,
		override: layout.override,
		runningCommit: layout.runningCommit,
	})[key];

function hashOf(path: string): string | null {
	try {
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return null;
	}
}

/** A full git commit id (SHA-1 or SHA-256). */
const COMMIT_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

function fsyncPath(path: string): void {
	const fd = openSync(path, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function fsyncDir(path: string): void {
	try {
		fsyncPath(path);
	} catch {
		// a file system that cannot sync a folder: the files themselves are synced
	}
}

/** The marker, written under a temporary name, synced, then renamed: it is whole or not there. */
function writeMarker(layout: StackLayout, marker: Marker): void {
	const path = markerPath(layout);
	mkdirSync(layout.neoDir, { recursive: true, mode: 0o700 });
	const tmp = `${path}.tmp`;
	const fd = openSync(tmp, "w", 0o600);
	try {
		writeSync(fd, JSON.stringify(marker));
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, path);
	fsyncDir(layout.neoDir);
}

/** A temporary marker that a kill or a failed write left. Never fails the caller: it is only litter. */
function dropTmp(layout: StackLayout): void {
	try {
		rmSync(`${markerPath(layout)}.tmp`, { force: true });
	} catch {
		// not removable now (a full or read-only disk); the next start tries again
	}
}

type Read =
	| { kind: "none" }
	| { kind: "torn" }
	| { kind: "newer" }
	| { kind: "marker"; marker: Marker };

function readMarker(layout: StackLayout): Read {
	const text = readTextOrNull(markerPath(layout));
	if (text === null) return { kind: "none" };
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return { kind: "torn" };
	}
	const v = (json as { v?: unknown } | null)?.v;
	if (typeof v === "number" && Number.isInteger(v) && v > 1)
		return { kind: "newer" };
	const parsed = Marker.safeParse(json);
	// The renames only start after a whole marker was renamed in, so an unreadable one means none was made.
	return parsed.success
		? { kind: "marker", marker: parsed.data }
		: { kind: "torn" };
}

/** Every file of the set is as the marker says: still beside the old one with that hash, or already renamed in. */
function matches(layout: StackLayout, marker: Marker): boolean {
	for (const key of SET_KEYS) {
		const want = marker.files[key];
		if (want === undefined) continue;
		const next = nextOf(layout, key);
		if (hashOf(existsSync(next) ? next : finalOf(layout, key)) !== want)
			return false;
	}
	return true;
}

/** The renames of the set; each one is safe to repeat. Only the files the marker names are touched. */
function finishSet(layout: StackLayout, marker: Marker, at: KillPoint): void {
	// The old merged text goes before anything else: a kill in the middle leaves it absent, never beside another override.
	if (marker.files.deployed === undefined || existsSync(layout.deployedNext)) {
		rmSync(layout.deployed, { force: true });
		at("removed:deployed");
	}
	for (const key of SET_KEYS) {
		if (marker.files[key] === undefined) continue;
		const next = nextOf(layout, key);
		if (!existsSync(next)) continue;
		renameSync(next, finalOf(layout, key));
		at(`renamed:${key}`);
	}
}

/**
 * Switches to the new set. Every `*.next` file of the set exists when this is called (`deployedNext` only when the merged
 * view could be made, `runningCommitNext` only for a git stack).
 *
 * The marker is a safety, not a precondition: when the files cannot be made durable or the marker cannot be written (a full
 * disk), the renames are done without it, as before the marker existed, and `journaled: false` says so. An error of the
 * renames themselves is thrown.
 */
export function commitSet(
	layout: StackLayout,
	jobId: string,
	at: KillPoint = () => {},
): { journaled: boolean; reason?: string } {
	const files: Marker["files"] = {};
	for (const key of SET_KEYS) {
		const next = nextOf(layout, key);
		if (!existsSync(next)) continue;
		const hash = hashOf(next);
		if (hash) files[key] = hash;
	}
	const marker: Marker = { v: 1, job: jobId, files };
	const attempt = (work: () => void): string | null => {
		try {
			work();
			return null;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	};
	let failure = attempt(() => {
		for (const key of SET_KEYS) {
			const next = nextOf(layout, key);
			if (existsSync(next)) fsyncPath(next);
		}
		fsyncDir(layout.neoDir);
	});
	if (failure === null) {
		at("synced");
		failure = attempt(() => writeMarker(layout, marker));
	}
	if (failure !== null) {
		dropTmp(layout);
		finishSet(layout, marker, at);
		return { journaled: false, reason: failure };
	}
	at("marker");
	finishSet(layout, marker, at);
	at("renamed");
	rmSync(markerPath(layout), { force: true });
	fsyncDir(layout.neoDir);
	at("marker-removed");
	return { journaled: true };
}

/**
 * The start of a deploy or an action: a deploy that was cut off after its marker is finished first. A deploy (`deploy: true`)
 * also drops what a deploy that never became the deployed one left of its views, and settles a `running.next.commit` that
 * a version of neod before the marker left at its renames (frozen.json renamed in: the commit counts when it is a whole
 * commit id; not yet: it goes).
 * An action leaves a failed deploy's `*.next` files alone: they are what the next stack is compared with (footprints).
 *
 * A marker that is half written is dropped (no rename was made). One whose files do not match its hashes (a neod from before
 * the marker, or another job, wrote its own `*.next` files since) is dropped too and promotes and deletes nothing. One from a
 * newer neod is left alone: `NewerMarkerError`. A temporary marker file that a kill left is removed.
 */
export function recoverApplyState(
	layout: StackLayout,
	opts: { deploy: boolean; log?: (line: string) => void },
	at: KillPoint = () => {},
): { rolledForward: boolean } {
	dropTmp(layout);
	const read = readMarker(layout);
	if (read.kind === "newer") {
		opts.log?.(
			"The files of this stack were left by a newer neod: nothing was changed.",
		);
		throw new NewerMarkerError();
	}
	if (read.kind === "torn") {
		opts.log?.("An unfinished switch of the state files was dropped.");
		rmSync(markerPath(layout), { force: true });
	}
	if (read.kind === "marker") {
		if (matches(layout, read.marker)) {
			finishSet(layout, read.marker, at);
			rmSync(markerPath(layout), { force: true });
			fsyncDir(layout.neoDir);
			return { rolledForward: true };
		}
		opts.log?.(
			"The marker of an earlier deploy does not match the files beside it: nothing was promoted and nothing deleted.",
		);
		rmSync(markerPath(layout), { force: true });
		fsyncDir(layout.neoDir);
	}
	if (!opts.deploy) return { rolledForward: false };
	if (existsSync(layout.runningCommitNext)) {
		if (existsSync(layout.frozenNext))
			rmSync(layout.runningCommitNext, { force: true });
		else if (
			COMMIT_ID.test(readTextOrNull(layout.runningCommitNext)?.trim() ?? "")
		)
			renameSync(layout.runningCommitNext, layout.runningCommit);
		else rmSync(layout.runningCommitNext, { force: true });
	}
	rmSync(layout.deployedNext, { force: true });
	rmSync(layout.deployedOverrideNext, { force: true });
	return { rolledForward: false };
}
