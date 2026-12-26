import { createHash } from "node:crypto";
import {
	type AttentionItem,
	DEFAULT_DESKTOP_PREFS,
	diskGrowthHref,
	type Filesystem,
	type Regional,
	utcDay,
	utcTime,
} from "@neo/shared";
import { compareDeep, type DiskDelta } from "./compare.js";
import type { DiskStore } from "./store.js";

// Home's items for the Disk app (docs/superpowers/specs/2026-11-26-disk-app-design.md, 4): a local file system above 85 % warns,
// above 95 % is an error; a folder above 1 GiB that grew by more than 10 GiB or 50 % between the last two scans of its root is a
// warning (at most five, the largest growth first). The file systems are read now and then, the growth is worked out after each
// scan (it unpacks two trees), so `attention()` itself is a plain read.

const GIB = 2 ** 30;
const WARN_PERCENT = 85;
const ERROR_PERCENT = 95;
const GROWTH_FLOOR_BYTES = 1 * GIB;
const GROWTH_BYTES = 10 * GIB;
const GROWTH_RATIO = 0.5;
const MAX_GROWTH_ITEMS = 5;
const MAX_ID = 200;
const MAX_PATH_IN_TITLE = 200;

const gib = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GiB`;

/** An id of at most 200 characters that stays distinct: a long one keeps its start and ends with a hash of the whole. */
function idOf(prefix: string, ...parts: string[]): string {
	const full = `${prefix}:${parts.join(":")}`;
	if (full.length <= MAX_ID) return full;
	const hash = createHash("sha256")
		.update(parts.join("\u0000"))
		.digest("hex")
		.slice(0, 12);
	return `${full.slice(0, MAX_ID - 13)}~${hash}`;
}

const shorten = (path: string): string =>
	path.length <= MAX_PATH_IN_TITLE
		? path
		: `…${path.slice(path.length - (MAX_PATH_IN_TITLE - 1))}`;

/** A local file system above 85 % is a warning, above 95 % an error; a NAS share is not judged here. */
export function diskFullItems(filesystems: Filesystem[]): AttentionItem[] {
	const out: AttentionItem[] = [];
	for (const f of filesystems) {
		if (f.kind !== "local" || f.usedPercent <= WARN_PERCENT) continue;
		out.push({
			id: idOf("disk-full", f.mount),
			level: f.usedPercent > ERROR_PERCENT ? "error" : "warn",
			title: `${shorten(f.mount)} is ${Math.round(f.usedPercent)} % full`,
			detail: `${gib(f.freeBytes)} free of ${gib(f.sizeBytes)}. Open the Disk app to see what uses the space.`,
			href: "/disk",
		});
	}
	return out;
}

/** The file systems of a second box as it last told them. */
export interface BoxFilesystems {
	box: string;
	name: string;
	mounts: { mount: string; usedBytes: number; totalBytes: number }[];
	/** Null while the box is heard from; else when it was last (epoch ms). */
	since: number | null;
	/**
	 * Whether an item may name the mount point, which is the box's own text: on the owner's Home, never for the Assistant,
	 * MCP or an API token, which act on what they read.
	 */
	mountNames: boolean;
	/** The form the owner reads that day and time in. */
	regional?: Regional | undefined;
}

/** The only mount points of a second box that an item names at all. */
const PLAIN_MOUNT = /^\/[A-Za-z0-9/._-]{0,63}$/;

/**
 * The same limits for a second box: the box in the id, so that a mount of the same name here is another item, and in the
 * title. What a box that is not heard from said last stays, with when that was.
 */
export function boxDiskFullItems({
	box,
	name,
	mounts,
	since,
	mountNames,
	regional = DEFAULT_DESKTOP_PREFS.regional,
}: BoxFilesystems): AttentionItem[] {
	const out: AttentionItem[] = [];
	const told = new Set<string>();
	for (const f of mounts) {
		if (!(f.totalBytes > 0) || told.has(f.mount)) continue;
		told.add(f.mount);
		const plain = mountNames && PLAIN_MOUNT.test(f.mount);
		// another mount is another item, without its text
		const key = plain
			? f.mount
			: `#${createHash("sha256").update(f.mount).digest("hex").slice(0, 12)}`;
		const percent = Math.min(100, (f.usedBytes / f.totalBytes) * 100);
		if (Math.round(percent * 10) / 10 <= WARN_PERCENT) continue;
		const free = `${gib(Math.max(0, f.totalBytes - f.usedBytes))} free of ${gib(f.totalBytes)}`;
		out.push({
			id: idOf("disk-full", box, key),
			level: percent > ERROR_PERCENT ? "error" : "warn",
			title: `${plain ? f.mount : "A file system"} on ${name} is ${Math.round(percent)} % full`,
			detail:
				since === null
					? `${free}. Open Activity > System of ${name}.`
					: `${free} when ${name} was last heard from, ${utcDay(since, regional)} ${utcTime(since, regional)} UTC.`,
			href: `/activity/system?box=${box}`,
		});
	}
	return out;
}

/** What grew enough to be told: above 1 GiB now, and up by more than 10 GiB or 50 % (a new folder: by size alone). */
const qualifies = (d: DiskDelta): boolean =>
	d.status !== "removed" &&
	d.delta > 0 &&
	d.after > GROWTH_FLOOR_BYTES &&
	(d.delta > GROWTH_BYTES ||
		(d.before > 0 && d.delta / d.before > GROWTH_RATIO));

const below = (parent: string, path: string): boolean =>
	path !== parent && (parent === "/" || path.startsWith(`${parent}/`));

/**
 * The growth of one root: the folders of `deltas` that qualify, without the ones above a folder that explains them. A folder
 * is left out when the folders beneath it that qualify (the lowest ones) add up to half of its own growth or more: the growth is
 * reported where it happened. The largest growth first, at most five.
 */
export function growthItems(
	root: string,
	deltas: DiskDelta[],
): AttentionItem[] {
	const candidates = deltas.filter(qualifies);
	const kept = candidates.filter((a) => {
		const inside = candidates.filter((b) => below(a.path, b.path));
		if (inside.length === 0) return true;
		const lowest = inside.filter(
			(b) => !inside.some((c) => below(b.path, c.path)),
		);
		const explained = lowest.reduce((sum, b) => sum + b.delta, 0);
		return explained * 2 < a.delta;
	});
	return kept
		.sort((a, b) => b.delta - a.delta || (a.path < b.path ? -1 : 1))
		.slice(0, MAX_GROWTH_ITEMS)
		.map((d) => ({
			id: idOf("disk-growth", root, d.path),
			level: "warn" as const,
			title: `${shorten(d.path)} grew by ${gib(d.delta)}`,
			detail:
				d.status === "added"
					? `New since the last scan: ${gib(d.after)} on disk.`
					: `${gib(d.before)} to ${gib(d.after)} on disk since the scan before (${Math.round((d.delta / d.before) * 100)} % more).`,
			href: diskGrowthHref(root, d.path),
		}));
}

export interface DiskAttentionDeps {
	filesystems: () => Promise<Filesystem[]>;
	store: Pick<DiskStore, "roots" | "history" | "tree">;
	onError: (what: string, error: unknown) => void;
	/** Default 60 s. */
	refreshMs?: number;
}

/** Home's items for the Disk app: the file system list as last read and the growth as last worked out. */
export class DiskAttention {
	private full: AttentionItem[] = [];
	private growth: AttentionItem[] = [];
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(private readonly deps: DiskAttentionDeps) {}

	attention(): AttentionItem[] {
		return [...this.full, ...this.growth];
	}

	/** Reads the file systems again; a failure keeps what was known. */
	async refreshFilesystems(): Promise<void> {
		try {
			this.full = diskFullItems(await this.deps.filesystems());
		} catch (error) {
			this.deps.onError("the file systems for Home", error);
		}
	}

	/** Works the growth out again from the last two complete nightly scans of every root (the last two of a NAS share). */
	async refreshGrowth(): Promise<void> {
		try {
			const all: AttentionItem[] = [];
			for (const root of this.deps.store.roots()) {
				// The night against the night before: a scan someone started by hand in between is not one of them. A NAS share
				// is never scanned at night, so for it the last two complete scans are the ones.
				const [latest, before] = this.deps.store
					.history(root)
					.filter(
						(h) =>
							h.state === "done" &&
							(h.origin === "nightly" || h.kind === "nas"),
					);
				if (!latest || !before) continue;
				const [a, b] = await Promise.all([
					this.deps.store.tree(before.id),
					this.deps.store.tree(latest.id),
				]);
				if (!a || !b) continue;
				all.push(...growthItems(root, compareDeep(a, b)));
			}
			// across roots: the five largest, by the size that is in the title
			this.growth = all.sort(byGrowth).slice(0, MAX_GROWTH_ITEMS);
		} catch (error) {
			this.deps.onError("the growth of the folders for Home", error);
		}
	}

	async refresh(): Promise<void> {
		await this.refreshFilesystems();
		await this.refreshGrowth();
	}

	start(): void {
		if (this.timer) return;
		void this.refresh();
		this.timer = setInterval(
			() => void this.refreshFilesystems(),
			this.deps.refreshMs ?? 60_000,
		);
		this.timer.unref();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}
}

/** Items of several roots, the largest growth first: the size is in the title (`grew by 12.0 GiB`). */
const growthOf = (item: AttentionItem): number =>
	Number(/grew by ([0-9.]+) GiB$/.exec(item.title)?.[1] ?? 0);
const byGrowth = (a: AttentionItem, b: AttentionItem): number =>
	growthOf(b) - growthOf(a) || (a.id < b.id ? -1 : 1);
