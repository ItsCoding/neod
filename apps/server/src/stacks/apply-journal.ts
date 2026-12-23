import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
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
 * durable, writes the marker `apply.commit` (which names the job and says which optional files belong to the set), then
 * renames them one by one, then removes the marker. At the start of every deploy and every action on the stack,
 * `recoverApplyState` finishes the renames when the marker is there; a kill can therefore leave only the old set (no marker:
 * nothing was renamed yet) or the new set (marker: the renames are finished first), never a mix.
 *
 * What the set holds: `override.yaml`, `frozen.json`, `frozen.env`, `deployed.yaml`, `deployed-override.yaml` and, for a git
 * stack, `running.commit`. `stack.env` and `secrets.env` are not part of it: both the old and the new set read them in place.
 */

/** Where the work stands, told to a test that wants to cut it off ("kill the job here"). Production passes nothing. */
export type KillPoint = (point: string) => void;

const Marker = z.object({
	v: z.literal(1),
	job: z.string().max(100),
	/** `absent`: the new deploy has no merged view (Compose could not make it), the old one goes with the old set. */
	deployed: z.enum(["present", "absent"]),
	runningCommit: z.boolean(),
});
type Marker = z.infer<typeof Marker>;

export const markerPath = (layout: StackLayout): string =>
	join(layout.neoDir, "apply.commit");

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

function readMarker(layout: StackLayout): Marker | null {
	const text = readTextOrNull(markerPath(layout));
	if (text === null) return null;
	try {
		return Marker.parse(JSON.parse(text));
	} catch {
		// The renames only start after a whole marker was renamed in, so an unreadable one means none was made.
		rmSync(markerPath(layout), { force: true });
		rmSync(`${markerPath(layout)}.tmp`, { force: true });
		return null;
	}
}

/** The renames of the set; each one is safe to repeat. */
function finishSet(layout: StackLayout, marker: Marker, at: KillPoint): void {
	// The old merged text goes before anything else: a kill in the middle leaves it absent, never beside another override.
	if (marker.deployed === "absent" || existsSync(layout.deployedNext)) {
		rmSync(layout.deployed, { force: true });
		at("removed:deployed");
	}
	const rename = (next: string, to: string, name: string) => {
		if (!existsSync(next)) return;
		renameSync(next, to);
		at(`renamed:${name}`);
	};
	rename(
		layout.deployedOverrideNext,
		layout.deployedOverride,
		"deployedOverride",
	);
	if (marker.deployed === "present")
		rename(layout.deployedNext, layout.deployed, "deployed");
	rename(layout.frozenEnvNext, layout.frozenEnv, "frozenEnv");
	rename(layout.frozenNext, layout.frozen, "frozen");
	rename(layout.overrideNext, layout.override, "override");
	if (marker.runningCommit)
		rename(layout.runningCommitNext, layout.runningCommit, "runningCommit");
}

/**
 * Switches to the new set. Every `*.next` file of the set exists when this is called (`deployedNext` only when the merged
 * view could be made, `runningCommitNext` only for a git stack).
 */
export function commitSet(
	layout: StackLayout,
	jobId: string,
	at: KillPoint = () => {},
): void {
	const marker: Marker = {
		v: 1,
		job: jobId,
		deployed: existsSync(layout.deployedNext) ? "present" : "absent",
		runningCommit: existsSync(layout.runningCommitNext),
	};
	for (const file of [
		layout.frozenNext,
		layout.frozenEnvNext,
		layout.overrideNext,
		layout.deployedOverrideNext,
		layout.deployedNext,
		layout.runningCommitNext,
	])
		if (existsSync(file)) fsyncPath(file);
	fsyncDir(layout.neoDir);
	at("synced");
	writeMarker(layout, marker);
	at("marker");
	finishSet(layout, marker, at);
	at("renamed");
	rmSync(markerPath(layout), { force: true });
	fsyncDir(layout.neoDir);
	at("marker-removed");
}

/**
 * The start of a deploy or an action: a deploy that was cut off after its marker is finished first. A deploy (`deploy: true`)
 * also drops what a deploy that never became the deployed one left of its views, and settles a `running.next.commit` that
 * a version of neod before the marker left at its renames (frozen.json renamed in: the commit counts when it is a whole
 * commit id; not yet: it goes).
 * An action leaves a failed deploy's `*.next` files alone: they are what the next stack is compared with (footprints).
 */
export function recoverApplyState(
	layout: StackLayout,
	opts: { deploy: boolean },
	at: KillPoint = () => {},
): { rolledForward: boolean } {
	const marker = readMarker(layout);
	if (marker) {
		finishSet(layout, marker, at);
		rmSync(markerPath(layout), { force: true });
		fsyncDir(layout.neoDir);
		return { rolledForward: true };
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
