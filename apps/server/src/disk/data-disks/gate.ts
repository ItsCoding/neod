import { posix } from "node:path";
import { DATA_DISKS_ROOT, type DataSlot, NeoError } from "@neo/shared";
import type {
	StackStorageDep,
	StorageGate,
} from "../../stacks/storage-gate.js";
import { type DataDisks, unusable } from "./service.js";

// The storage gate of data disks: a stack with a folder on one does not start while that disk is not ready, so it never
// starts on the empty folder below; what runs on a disk that goes is stopped, and started once the disk is back.

/** How long a disk has to be ready again before what waits for it is started. */
const BACK_AFTER_MS = 30_000;
/** The watch looks every half minute: a look that comes a moment early counts. */
const SLACK_MS = 1000;

const ON_DISK = new RegExp(`^${DATA_DISKS_ROOT}/(disk[1-8])(?:/|$)`);

export function createBlockGate(
	disks: () =>
		| Pick<DataDisks, "ensureMounted" | "lookAt" | "about">
		| undefined,
	clock: () => number,
): StorageGate {
	const none = (slot: DataSlot): string =>
		`There is no data disk at ${DATA_DISKS_ROOT}/${slot}`;
	const slotOf = (dep: StackStorageDep): DataSlot | null =>
		dep.kind === "block" ? (dep.slot ?? null) : null;
	return {
		depsOf(paths) {
			const found = new Map<DataSlot, StackStorageDep>();
			for (const path of paths)
				for (const form of [path, posix.normalize(path)]) {
					const slot = ON_DISK.exec(form)?.[1] as DataSlot | undefined;
					if (slot) found.set(slot, { kind: "block", slot });
				}
			return [...found.values()];
		},
		async ready(dep, opts) {
			const slot = slotOf(dep);
			if (!slot) return { ok: true, message: null };
			const known = disks();
			if (!known)
				return { ok: false, message: "The data disks are not looked at yet" };
			if (opts?.start !== false)
				try {
					await known.ensureMounted(slot);
					return { ok: true, message: null };
				} catch (error) {
					if (!(error instanceof NeoError)) throw error;
					return {
						ok: false,
						message: error.code === "NOT_FOUND" ? none(slot) : error.message,
					};
				}
			const now = await known.lookAt(slot);
			if (!now) return { ok: false, message: none(slot) };
			if (now.state !== "ready")
				return { ok: false, message: unusable(now.name, slot, now.state) };
			return now.readyAt !== null &&
				clock() - now.readyAt >= BACK_AFTER_MS - SLACK_MS
				? { ok: true, message: null }
				: { ok: false, message: `The disk ${now.name} has just come back` };
		},
		async lost(dep) {
			const slot = slotOf(dep);
			const known = disks();
			if (!slot || !known) return null;
			const now = await known.lookAt(slot);
			if (!now) return none(slot);
			return now.state === "ready" || now.state === "preparing"
				? null
				: unusable(now.name, slot, now.state);
		},
		async newer(dep, since) {
			const slot = slotOf(dep);
			const about = slot ? disks()?.about(slot) : null;
			return about != null && about.setUpAt > since;
		},
		// the watch looks every half minute, which is as soon as a disk that came back counts
		onReady: () => () => {},
	};
}
