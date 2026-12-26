import { OwnerStep, type VmDriver } from "@neo/host";
import type { JobService } from "../jobs/service.js";
import { isFinal } from "../jobs/store.js";

// A backup that reads a running machine's disks in place puts a layer in front of each of them and merges it back when it is done.
// A job that was killed, a crash or a power cut leaves the layer: the machine runs on it (and would go on doing so, unnoticed).
// The layer's name says which job made it, so this finds the layers whose job is over and merges them. A layer holds what its
// machine wrote: one that no machine uses goes only when it stayed unused for an hour and was never written into.

/** How long a layer no machine uses has to be found so, by two rounds, before it is removed (the rounds are hourly). */
export const UNUSED_WAIT_MS = 55 * 60_000;

export interface OverlayRecoveryDeps {
	driver: Pick<
		VmDriver,
		"backupOverlays" | "endBackupSnapshot" | "removeBackupLayer"
	>;
	clock: () => number;
	/** When each layer no machine uses was first found so: kept by the caller between the rounds. */
	unused: Map<string, number>;
	jobs: Pick<JobService, "get">;
	/** Takes the machine for the merge; null while something else works on it. */
	hold: (machine: string) => Promise<(() => void) | null>;
	log: (message: string, detail: Record<string, unknown>) => void;
	/** neod is shutting down: asked before each layer, and nothing further is started once it says so. */
	stopping?: () => boolean;
}

export interface OverlayRecovery {
	/** Machines whose layer was merged now. */
	merged: string[];
	/** Machines that are still on a layer because the merge failed. */
	failed: { machine: string; reason: string }[];
	/** Machines that are still on a layer and were not tried: something else works on them. */
	skipped: string[];
	/** Layers no machine uses that something was written into: never removed. */
	kept: string[];
	/** Layers kept because these machines' disk files cannot all be read: one of them may lean on the layer. */
	unread: { volume: string; machines: string[] }[];
}

/**
 * A box's driver as the recovery asks it. A layer a unit of the box still works on is that unit's to merge (it does so by
 * itself when nobody renews it); a command the owner has to type is typed in that box's Terminal.
 */
export function boxRecovery(
	vm: VmDriver,
	where: string,
): OverlayRecoveryDeps["driver"] {
	return {
		backupOverlays: async () =>
			((await vm.layers?.list())?.layers ?? [])
				.filter((layer) => !layer.held)
				.map(({ id, volume, machine }) => ({ id, volume, machine })),
		endBackupSnapshot: (name, id, targets) =>
			vm.endBackupSnapshot(name, id, targets).catch((error: unknown) => {
				if (error instanceof OwnerStep)
					throw new OwnerStep(`In the Terminal of ${where}: ${error.message}`);
				throw error;
			}),
		removeBackupLayer: (volume, opts) => vm.removeBackupLayer(volume, opts),
	};
}

export async function recoverBackupOverlays(
	deps: OverlayRecoveryDeps,
): Promise<OverlayRecovery> {
	const out: OverlayRecovery = {
		merged: [],
		failed: [],
		skipped: [],
		kept: [],
		unread: [],
	};
	const found = await deps.driver.backupOverlays();
	/** The job of a layer is over (or the job store does not know it any more): nobody else will merge it. */
	const over = (id: string): boolean => {
		const view = deps.jobs.get(id);
		return !view || isFinal(view.state);
	};
	const seen = new Set<string>();
	/** The layers that are still on their way to being removed after this round. */
	const waiting = new Set<string>();
	for (const { id, volume, machine } of found) {
		// a shutdown: what is not started yet waits for the next start, so that no merge is cut in the middle
		if (deps.stopping?.()) break;
		if (!over(id)) continue;
		if (machine === null) {
			if (volume === null) continue;
			const since = deps.unused.get(volume);
			try {
				const result = await deps.driver.removeBackupLayer(volume, {
					remove: since !== undefined && deps.clock() - since >= UNUSED_WAIT_MS,
				});
				if (result === "removed")
					deps.log("a backup layer that no machine uses was removed", {
						volume,
					});
				else if (result === "data") out.kept.push(volume);
				else if (typeof result === "object")
					out.unread.push({ volume, machines: result.unread });
				else if (result === "empty") {
					deps.unused.set(volume, since ?? deps.clock());
					waiting.add(volume);
				}
			} catch (error) {
				deps.log("a backup layer that no machine uses could not be removed", {
					volume,
					error: error instanceof Error ? error.message : "?",
				});
			}
			continue;
		}
		// one merge per machine and run takes all its disks
		const key = `${machine}/${id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const release = await deps.hold(machine);
		if (!release) {
			out.skipped.push(machine);
			continue;
		}
		// the stop may have come while the machine was being taken
		if (deps.stopping?.()) {
			release();
			break;
		}
		try {
			if ((await deps.driver.endBackupSnapshot(machine, id)) === "merged") {
				out.merged.push(machine);
				deps.log("a backup layer that was left behind was merged", {
					machine,
					job: id,
				});
			}
		} catch (error) {
			const reason = error instanceof Error ? error.message : "unknown error";
			out.failed.push({ machine, reason });
			deps.log("a backup layer could not be merged", {
				machine,
				job: id,
				error: reason,
			});
		} finally {
			release();
		}
	}
	// a merge takes all the layers of its run, also one that was judged before it
	if (out.merged.length > 0 && out.kept.length + out.unread.length > 0) {
		const there = new Set(
			(await deps.driver.backupOverlays()).map((f) => f.volume),
		);
		out.kept = out.kept.filter((volume) => there.has(volume));
		out.unread = out.unread.filter((u) => there.has(u.volume));
	}
	// used, busy, gone or not looked at this time: the wait starts over
	for (const volume of [...deps.unused.keys()])
		if (!waiting.has(volume)) deps.unused.delete(volume);
	return out;
}
