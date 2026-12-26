import { MEMORY_NAS_PATH, MEMORY_NAS_UNIT, type MountName } from "@neo/shared";
import { FIXED, unitDirs } from "./limits.js";
import {
	createShareBind,
	renderShareBindUnit,
	type ShareBind,
	type ShareBindDeps,
} from "./notes-bind.js";
import type { Handlers, OpsModule } from "./ops.js";

// Memory's stored conversations on a NAS share: `<share>/<box>/memory` bound onto `/var/lib/neomemorynas`, built like the
// Notes folder (notes-bind.ts has the rules and the residual risk). No path comes from the caller: the share is a `MountName`
// of a share whose mount unit the helper wrote, `box` is one plain folder name, the rest is fixed. The files there are sealed
// by neod (memory/raw-store.ts).

/** The only unit this module writes. */
export const MEMORY_BIND_UNIT_NAMES: RegExp[] = [
	/^var-lib-neomemorynas\.mount$/,
];

/** The folder inside the share: neod's folder of this box, and Memory's in it. */
const folderOf = (box: string) => [box, "memory"] as const;

export const renderMemoryBindUnit = (share: MountName, box: string): string =>
	renderShareBindUnit({
		share,
		folder: folderOf(box).join("/"),
		where: MEMORY_NAS_PATH,
		comment: `Memory's folder of the NAS share "${share}" (managed by neo, moved there in the Memory app)`,
		description: `neo Memory folder on NAS share ${share}`,
	});

export type MemoryBindDeps = ShareBindDeps;

export const defaultMemoryBindDeps = (): MemoryBindDeps => ({
	...unitDirs(),
	mountRoot: FIXED.mountRoot,
});

export type MemoryBindOp = "memory.bind.start" | "memory.bind.stop";

export function createMemoryBindModule(
	deps: MemoryBindDeps,
): OpsModule & { ops: Pick<Handlers, MemoryBindOp> } {
	const spec: ShareBind = {
		op: "memory",
		name: "Memory",
		unit: MEMORY_NAS_UNIT,
		unitNames: MEMORY_BIND_UNIT_NAMES,
		mountPoint: deps.mountPoint ?? MEMORY_NAS_PATH,
	};
	const bind = createShareBind(spec, deps);
	return {
		unitNames: MEMORY_BIND_UNIT_NAMES,
		ops: {
			"memory.bind.start": ({ share, box }) =>
				bind.start(share, folderOf(box), renderMemoryBindUnit(share, box)),
			"memory.bind.stop": () => bind.stop(),
		},
	};
}
