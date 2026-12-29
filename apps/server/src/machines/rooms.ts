import { existsSync, statfsSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { Release } from "./guard.js";

/** `statfs.type` magic numbers of file systems whose sub-volumes have their own device id but one pool of space. */
const BTRFS_MAGIC = 0x9123683e;
const ZFS_MAGIC = 0x2fc12fc1;
export const sharesSpaceAcrossDevices = (fsType: number): boolean =>
	fsType === BTRFS_MAGIC || fsType === ZFS_MAGIC;

/** The nearest directory that exists: a staging directory is created on the first upload. */
export function nearestExisting(path: string): string {
	let dir = path;
	while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
	return dir;
}

function filesystemDevice(path: string): number | undefined {
	try {
		const dir = nearestExisting(path);
		if (sharesSpaceAcrossDevices(statfsSync(dir).type)) return undefined;
		return statSync(dir).dev;
	} catch {
		return undefined;
	}
}

/** Bytes that work still has to write below a folder. */
export interface Promised {
	dir: string;
	bytes: number;
}

/**
 * The room that work in flight was promised, per file system, for everything of neod that writes much on a disk: the machines (through
 * their guard), the data of apps and Docker's images. Each asks it before it starts, so two that go to one disk at the same time do not
 * both count the same free room.
 */
export class DiskRooms {
	private readonly reserved = new Map<string, number>();
	private readonly sources: (() => Promised[])[] = [];

	/** `deviceOf`: as in `DiskGuardOptions`. */
	constructor(
		private readonly deviceOf: (
			path: string,
		) => string | number | undefined = filesystemDevice,
	) {}

	/** Places with the same key are one filesystem. An unknown device gets a key of its own and counts as shared. */
	keyOf(path: string): { key: string; known: boolean } {
		const dev = this.deviceOf(path);
		return dev === undefined
			? { key: "unknown", known: false }
			: { key: `dev:${dev}`, known: true };
	}

	/** Work that writes down itself what it still has to write; asked at every check, and never waited for. */
	from(source: () => Promised[]): void {
		this.sources.push(source);
	}

	promised(key: string): number {
		let bytes = this.reserved.get(key) ?? 0;
		for (const source of this.sources)
			for (const p of source())
				if (this.keyOf(p.dir).key === key) bytes += p.bytes;
		return bytes;
	}

	promisedAt(dir: string): number {
		return this.promised(this.keyOf(dir).key);
	}

	add(key: string, delta: number): void {
		const next = (this.reserved.get(key) ?? 0) + delta;
		if (next > 0) this.reserved.set(key, next);
		else this.reserved.delete(key);
	}

	/** Takes `bytes` below `dir`. Whoever asks has just looked whether they fit, with no await in between. */
	hold(dir: string, bytes: number): Release {
		const { key } = this.keyOf(dir);
		let held = bytes;
		this.add(key, held);
		let released = false;
		const release: Release = () => {
			if (released) return;
			released = true;
			this.add(key, -held);
		};
		release.progress = (written) => {
			if (released || !Number.isFinite(written)) return;
			const left = Math.max(0, bytes - written);
			if (left >= held) return; // never grows
			this.add(key, left - held);
			held = left;
		};
		return release;
	}
}
