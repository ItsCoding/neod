import type { VmDriver, VolumeInfo } from "@neo/host";
import {
	type IsoImage,
	type IsoKind,
	isNasPool,
	isSeedName,
	type Machine,
	type NasPoolName,
} from "@neo/shared";
import { DeadlineError, within } from "../storage/browse.js";

/** Drivers, disk images and installers, from the file name alone. */
export function guessKind(name: string): IsoKind {
	const lower = name.toLowerCase();
	if (lower.startsWith("virtio-win")) return "drivers";
	if (/\.(qcow2|vmdk|vhdx|img|raw|xz)$/.test(lower)) return "disk-image";
	if (lower.startsWith("win") || lower.endsWith(".iso")) return "installer";
	return "other";
}

const NAS_READ_MS = 10_000;
const NAS_IMAGE_FILE = /\.(iso|img|qcow2|raw|vmdk|vhdx)$/i;

/** One file of a NAS pool as the library shows it. */
export interface NasVolume {
	pool: NasPoolName;
	folder: string | null;
	volume: VolumeInfo;
}

export interface ListOptions {
	/**
	 * The share behind the NAS folder does not answer. libvirt stats the files when it describes a volume, which would
	 * hang with the share, so the NAS pools are not asked: `nasCache` (what the last good listing saw) is shown instead,
	 * every image marked unavailable.
	 */
	nasUnavailable?: boolean;
	nasCache?: NasVolume[];
	/** How long reading the NAS pools may take before the cache is shown instead (default 10 s). */
	nasReadMs?: number;
	/** Called with the NAS files of a listing that read the pools (the cache of the next one). */
	onNasVolumes?: (volumes: NasVolume[]) => void;
}

/**
 * The image library: the files of `neo-iso`, each with the machines that have it in a CD drive. `machines` are the
 * machines to look at; a machine that cannot be read is skipped (the list still answers).
 */
export async function listIsos(
	driver: Pick<VmDriver, "volumes" | "pools" | "get">,
	machines: Pick<Machine, "name">[],
	opts: ListOptions = {},
): Promise<IsoImage[]> {
	// the CDs neod makes for a machine's first start lie here too, and are nobody's to use
	const volumes = (await driver.volumes("neo-iso")).filter(
		(volume) => !isSeedName(volume.name),
	);
	// The NAS folder (`neo-nas`) and, with subfolders, one pool per subfolder (`neo-nas-<hex>`) once the owner set one.
	// These lists are what the pools saw when they were last read: listing never re-reads the share (2c.8).
	let nasVolumes: NasVolume[];
	let stalled = opts.nasUnavailable === true;
	if (stalled) {
		nasVolumes = opts.nasCache ?? [];
	} else {
		const pools = await driver.pools();
		const nasPools = pools.filter((p) => isNasPool(p.name) && p.active);
		const base = pools.find((p) => p.name === "neo-nas")?.path;
		const folderOf = (pool: { name: string; path: string }): string | null => {
			if (pool.name === "neo-nas") return null;
			return base && pool.path.startsWith(`${base}/`)
				? pool.path.slice(base.length + 1)
				: (pool.path.split("/").pop() ?? null);
		};
		try {
			// A share that went silent since the last health check would hold libvirt (it stats the files): not for long.
			nasVolumes = await within(
				Promise.all(
					nasPools.map(async (pool) => ({
						pool: pool.name as NasPoolName,
						folder: folderOf(pool),
						volumes: await driver
							.volumes(pool.name as NasPoolName)
							.catch(() => []),
					})),
				).then((read) =>
					read.flatMap((p) =>
						// libvirt lists the sub directories of a directory pool as volumes too: only image files are images.
						p.volumes
							.filter((volume) => NAS_IMAGE_FILE.test(volume.name))
							.map((volume) => ({
								pool: p.pool,
								folder: p.folder,
								volume,
							})),
					),
				),
				opts.nasReadMs ?? NAS_READ_MS,
			);
			opts.onNasVolumes?.(nasVolumes);
		} catch (error) {
			if (!(error instanceof DeadlineError)) throw error;
			stalled = true;
			nasVolumes = opts.nasCache ?? [];
		}
	}
	const usedBy = new Map<string, IsoImage["usedBy"]>();
	let next = 0;
	const worker = async () => {
		for (;;) {
			const machine = machines[next++];
			if (!machine) return;
			const detail = await driver.get(machine.name).catch(() => null);
			for (const cd of detail?.cdroms ?? []) {
				if (!cd.image) continue;
				const key = `${cd.image.pool}/${cd.image.volume}`;
				const list = usedBy.get(key) ?? [];
				if (!list.some((u) => u.machine === machine.name))
					list.push({ machine: machine.name, how: "attached" });
				usedBy.set(key, list);
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(4, machines.length) }, worker),
	);
	const image = (
		pool: "neo-iso" | NasPoolName,
		folder: string | null,
		v: (typeof volumes)[number],
	): IsoImage => ({
		name: v.name,
		pool,
		folder,
		sizeBytes: v.capacityBytes,
		kind: guessKind(v.name),
		addedAt: v.mtime,
		usedBy: usedBy.get(`${pool}/${v.name}`) ?? [],
		...(pool !== "neo-iso" && stalled ? { unavailable: true } : {}),
	});
	return [
		...volumes.map((v) => image("neo-iso", null, v)),
		...nasVolumes.map((n) => image(n.pool, n.folder, n.volume)),
	].sort(
		(a, b) => a.name.localeCompare(b.name) || a.pool.localeCompare(b.pool),
	);
}
