import { type HelperClient, helperOn, type VmDriver, vmOn } from "@neo/host";
import {
	type BoxId,
	isVmDiskPool,
	type Snapshot,
	type VmPoolName,
} from "@neo/shared";
import { poolsOf } from "./places.js";

export interface SnapshotSizesOptions {
	driver: Pick<VmDriver, "get" | "pools" | "volumes">;
	/** Without it, the RAM of internal snapshots stays unknown. */
	helper?: HelperClient;
	clock: () => number;
	/** The list never waits longer than this for sizes (default 2 s). */
	timeoutMs?: number;
	/** How long the sizes of one machine are reused (default 30 s). */
	ttlMs?: number;
}

type Sizes = Pick<Snapshot, "sizeBytes" | "memoryBytes">;
interface Computed {
	sizes: Map<string, Sizes>;
	/** False when something could not be read (helper down): the answer is not kept. */
	complete: boolean;
}
interface Entry {
	key: string;
	at: number;
	promise: Promise<Computed>;
}

const escapeRegExp = (text: string) =>
	text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Disk space of snapshots (2c.2), computed on list:
 *  - external: the overlay files `<disk>.<snapshot>.qcow2` of the machine plus the memory file `<machine>.<snapshot>.mem`,
 *    from the allocation of the volumes of `neo-vms` (after a pool refresh; no root needed);
 *  - internal: the VM state size from `qemu-img info` of the machine's first qcow2 disk through neo-helper. The disk
 *    delta is inside the image and unknown, so `sizeBytes` stays null.
 * Sizes are cached per machine for 30 s (keyed by the list of snapshot names, so a new snapshot is computed at once),
 * and a list never waits for them more than 2 s: after that they are null, and the computation, still running, fills
 * the cache for the next list.
 */
export class SnapshotSizes {
	private readonly cache = new Map<string, Entry>();
	private readonly timeoutMs: number;
	private readonly ttlMs: number;

	constructor(private readonly opts: SnapshotSizesOptions) {
		this.timeoutMs = opts.timeoutMs ?? 2000;
		this.ttlMs = opts.ttlMs ?? 30_000;
	}

	async fill(
		name: string,
		snapshots: Snapshot[],
		box: BoxId = "local",
	): Promise<Snapshot[]> {
		if (snapshots.length === 0) return snapshots;
		const key = snapshots
			.map((s) => s.name)
			.sort()
			.join("\u0000");
		const now = this.opts.clock();
		let entry = this.cache.get(name);
		if (!entry || entry.key !== key || now - entry.at >= this.ttlMs) {
			const fresh: Entry = {
				key,
				at: now,
				promise: this.compute(name, snapshots, box),
			};
			entry = fresh;
			this.cache.set(name, fresh);
			// An answer that is incomplete is not worth keeping for 30 s.
			void fresh.promise.then((done) => {
				if (!done.complete && this.cache.get(name) === fresh)
					this.cache.delete(name);
			});
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), this.timeoutMs);
		});
		const done = await Promise.race([entry.promise, late]);
		clearTimeout(timer);
		return snapshots.map((s) => ({
			...s,
			...(done?.sizes.get(s.name) ?? { sizeBytes: null, memoryBytes: null }),
		}));
	}

	private async compute(
		name: string,
		snapshots: Snapshot[],
		box: BoxId,
	): Promise<Computed> {
		const sizes = new Map<string, Sizes>();
		let complete = true;
		const driver = vmOn(this.opts.driver as VmDriver, box);
		try {
			const external = snapshots.filter((s) => s.kind === "external");
			if (external.length > 0) {
				await driver.pools({ refresh: true }).catch(() => []);
				// an overlay lies next to its disk, so in any pool the machine has a disk in
				const pools = poolsOf((await driver.get(name))?.disks ?? []);
				const bytes = new Map<string, number>();
				for (const pool of pools)
					for (const v of await driver.volumes(pool))
						bytes.set(v.name, v.allocationBytes);
				// An overlay is `<disk>.<snapshot>.qcow2`, and after earlier snapshots `<disk>.<earlier>...<snapshot>.qcow2`:
				// the parts between the disk and the snapshot must be names of this machine's snapshots, longest first.
				const known = snapshots
					.map((s) => escapeRegExp(s.name))
					.sort((a, b) => b.length - a.length)
					.join("|");
				for (const s of external) {
					const overlay = new RegExp(
						`^${escapeRegExp(name)}-disk\\d+(?:\\.(?:${known}))*\\.${escapeRegExp(s.name)}\\.qcow2$`,
					);
					let overlays = 0;
					let found = false;
					for (const [file, allocation] of bytes)
						if (overlay.test(file)) {
							overlays += allocation;
							found = true;
						}
					const memory = bytes.get(`${name}.${s.name}.mem`);
					sizes.set(
						s.name,
						found || memory !== undefined
							? {
									sizeBytes: overlays + (memory ?? 0),
									memoryBytes: memory ?? null,
								}
							: { sizeBytes: null, memoryBytes: null },
					);
				}
			}
			const internal = snapshots.filter(
				(s) => s.kind === "internal" && s.includesMemory,
			);
			if (internal.length > 0) {
				const state = await this.vmStateSizes(name, box);
				if (state === null) complete = false;
				else
					for (const s of internal) {
						const size = state.get(s.name);
						sizes.set(s.name, {
							sizeBytes: null,
							memoryBytes: size !== undefined && size > 0 ? size : null,
						});
					}
			}
		} catch {
			complete = false;
		}
		return { sizes, complete };
	}

	/** `vm-state-size` by snapshot name, or null when the helper cannot say. */
	private async vmStateSizes(
		name: string,
		box: BoxId,
	): Promise<Map<string, number> | null> {
		const local = this.opts.helper;
		if (!local) return null;
		const helper =
			box === "local"
				? local
				: helperOn(this.opts.driver as VmDriver, local, box);
		const detail = await this.opts.driver.get(name);
		const disk = detail?.disks.find(
			(d) => isVmDiskPool(d.pool) && d.volume && d.format === "qcow2",
		);
		if (!disk?.volume) return new Map();
		try {
			const info = await helper.call("qemu-img.info", {
				pool: disk.pool as VmPoolName,
				volume: disk.volume,
			});
			return new Map(info.snapshots.map((s) => [s.name, s.vmStateSize]));
		} catch {
			return null;
		}
	}
}
