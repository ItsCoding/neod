import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { NeoError } from "@neo/shared";
import { isExecTimeout } from "../exec.js";
import type { HostExec } from "../ports.js";

// Makes what was written to a pool durable without root: `sync -f PATH` opens PATH and calls syncfs(2) on its file system, which writes
// every dirty page of that file system (whoever wrote it: libvirtd for a `vol-upload`) and, since Linux 5.8, reports a write error of any
// file there as a non-zero exit. PATH must be readable by this account: libvirt's pool folders often are not (0711), so the nearest folder
// above it on the same file system (the same device) that is readable is used; the mount point is one of them. A bare `sync` is never
// used: it waits for every mount, and a NAS mount that hangs would hang it.

export interface FlushDeps {
	exec: HostExec;
	/** The device of a path (`st_dev`); a seam for tests. */
	deviceOf?(path: string): Promise<number>;
	/** Whether this account may read a path; a seam for tests. */
	readable?(path: string): Promise<boolean>;
}

const deviceOfReal = async (path: string): Promise<number> =>
	(await stat(path)).dev;

const readableReal = async (path: string): Promise<boolean> => {
	try {
		await access(path, constants.R_OK);
		return true;
	} catch {
		return false;
	}
};

/** The readable folder nearest to `dir` on its own file system: `dir` itself, else one above it with the same device. */
export async function readableOnSameFs(
	dir: string,
	deps: Pick<FlushDeps, "deviceOf" | "readable">,
): Promise<string> {
	const deviceOf = deps.deviceOf ?? deviceOfReal;
	const readable = deps.readable ?? readableReal;
	let device: number;
	try {
		device = await deviceOf(dir);
	} catch {
		throw new NeoError(
			"UNAVAILABLE",
			"The machine storage could not be looked at, so it cannot be told that the disks are written",
		);
	}
	let path = dir;
	for (;;) {
		const same = await deviceOf(path).then(
			(d) => d === device,
			() => false,
		);
		// a folder above the mount point is another file system: no folder of this one is readable
		if (!same) break;
		if (await readable(path)) return path;
		const up = dirname(path);
		if (up === path) break;
		path = up;
	}
	throw new NeoError(
		"UNAVAILABLE",
		"No folder of the machine storage's file system can be read by neod, so it cannot be told that the disks are written",
	);
}

/**
 * `sync -f` on the file system of `dir`. A non-zero exit (a write error) and a `sync` that has not ended within `waitMs` are UNAVAILABLE;
 * the late `sync` is told to stop and is not waited for (one that waits in the kernel cannot be stopped; the kernel goes on writing).
 */
export async function flushFileSystem(
	dir: string,
	waitMs: number,
	deps: FlushDeps,
): Promise<void> {
	const path = await readableOnSameFs(dir, deps);
	const minutes = Math.max(1, Math.round(waitMs / 60_000));
	const late = () =>
		new NeoError(
			"UNAVAILABLE",
			`The box did not confirm within ${minutes} minute${minutes === 1 ? "" : "s"} that the disks are written`,
		);
	let timer: NodeJS.Timeout | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(late()), waitMs);
		timer.unref?.();
	});
	// `exec` stops the child at its own timeout, a moment after ours; its answer is then not waited for
	const run = deps.exec("sync", ["-f", path], { timeoutMs: waitMs + 1_000 });
	run.catch(() => {});
	try {
		const result = await Promise.race([run, deadline]);
		if (result.code !== 0)
			throw new NeoError(
				"UNAVAILABLE",
				`The box could not write the disks to its storage (sync: ${result.stderr.trim().slice(0, 200) || `exit ${result.code}`})`,
			);
	} catch (error) {
		if (error instanceof NeoError && !isExecTimeout(error)) throw error;
		throw late();
	} finally {
		clearTimeout(timer);
	}
}
