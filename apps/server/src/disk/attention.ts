import { createHash } from "node:crypto";
import {
	type AttentionItem,
	type BoxId,
	DEFAULT_DESKTOP_PREFS,
	type DiskNode,
	diskGrowthHref,
	diskHref,
	type Filesystem,
	type Regional,
	utcDay,
	utcTime,
} from "@neo/shared";
import type { AttentionReader } from "../attention.js";
import type { DiskStore } from "./store.js";
import { joinPath } from "./tree.js";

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
/** Of a second box the growth is worked out for the roots scanned last, as many as one scan job has: it names them itself. */
const MAX_BOX_ROOTS = 40;
const MAX_ID = 200;
const MAX_PATH_IN_TITLE = 200;
/** The longest path the Disk app can be asked for. */
const MAX_PATH = 4096;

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
	box: BoxId;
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

/** The only mount points of a second box that an item names at all, and the only folders. */
export const PLAIN_MOUNT = /^\/[A-Za-z0-9/._-]{0,63}$/;
const PLAIN_FOLDER = /^\/[A-Za-z0-9/._-]{0,199}$/;

const hashOf = (text: string): string =>
	`#${createHash("sha256").update(text).digest("hex").slice(0, 12)}`;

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
		const key = plain ? f.mount : hashOf(f.mount);
		const percent = Math.min(100, (f.usedBytes / f.totalBytes) * 100);
		if (Math.round(percent * 10) / 10 <= WARN_PERCENT) continue;
		const free = `${gib(Math.max(0, f.totalBytes - f.usedBytes))} free of ${gib(f.totalBytes)}`;
		out.push({
			id: idOf("disk-full", box, key),
			level: percent > ERROR_PERCENT ? "error" : "warn",
			title: `${plain ? f.mount : "A file system"} on ${name} is ${Math.round(percent)} % full`,
			detail:
				since === null
					? `${free}. Open the Disk app of ${name}.`
					: `${free} when ${name} was last heard from, ${utcDay(since, regional)} ${utcTime(since, regional)} UTC.`,
			href: diskHref(undefined, undefined, box),
		});
	}
	return out;
}

/** A folder that grew, and the root whose scans say so. */
interface Growth {
	root: string;
	path: string;
	before: number;
	after: number;
	delta: number;
	/** It was not in the earlier scan. */
	added: boolean;
}

/** What grew enough to be told: above 1 GiB now, and up by more than 10 GiB or 50 % (a new folder: by size alone). */
const qualifies = (before: number, after: number): boolean =>
	after > before &&
	after > GROWTH_FLOOR_BYTES &&
	(after - before > GROWTH_BYTES ||
		(before > 0 && (after - before) / before > GROWTH_RATIO));

/** A folder on the way down, without its path: that is only written out for the few that are told. */
interface Place {
	parent: Place | null;
	name: string;
}

const pathOf = (place: Place): string =>
	place.parent === null
		? place.name
		: joinPath(pathOf(place.parent), place.name);

/**
 * The growth of one root between an earlier scan and a later one: the folders that qualify, without the ones above a folder that
 * explains them. A folder is left out when the folders beneath it that qualify (the lowest ones) add up to half of its own growth
 * or more: the growth is reported where it happened. The largest growth first, at most five.
 *
 * The sizes and names of a second box are what that box says, up to 50 000 folders that all grew, below a path of any length. So
 * this is one pass from the bottom up: no folder is compared with another one, and no path is made on the way.
 */
function grown(root: string, before: DiskNode, after: DiskNode): Growth[] {
	if (before.name !== after.name) return [];
	const best: { place: Place; was: number; now: number; added: boolean }[] = [];
	/** The growth of the lowest folders that qualify, from `place` down. */
	const visit = (
		place: Place,
		a: DiskNode | undefined,
		b: DiskNode,
	): number => {
		const earlier = new Map<string, DiskNode>();
		for (const child of a?.children ?? [])
			if (!child.other) earlier.set(child.name, child);
		let explained = 0;
		for (const child of b.children ?? [])
			if (!child.other)
				explained += visit(
					{ parent: place, name: child.name },
					earlier.get(child.name),
					child,
				);
		const was = a?.disk ?? 0;
		const delta = b.disk - was;
		if (!qualifies(was, b.disk)) return explained;
		if (explained * 2 < delta) {
			const at = best.findIndex((g) => g.now - g.was < delta);
			best.splice(at < 0 ? best.length : at, 0, {
				place,
				was,
				now: b.disk,
				added: a === undefined,
			});
			best.length = Math.min(best.length, MAX_GROWTH_ITEMS);
		}
		return explained > 0 ? explained : delta;
	};
	visit({ parent: null, name: after.name }, before, after);
	return best.map(({ place, was, now, added }) => ({
		root,
		path: pathOf(place),
		before: was,
		after: now,
		delta: now - was,
		added,
	}));
}

/** A second box whose folder grew, for an item about it. */
export interface GrowthBox {
	box: BoxId;
	name: string;
	/** Whether an item may name the folder: the same rule as `BoxFilesystems.mountNames`. */
	folderNames: boolean;
}

/** One folder that grew. On a second box its name is that box's text: shown to the owner when it is plain, to nobody else. */
function growthItem(g: Growth, on?: GrowthBox): AttentionItem {
	const { root, path } = g;
	const plain = PLAIN_FOLDER.test(path);
	return {
		id: !on
			? idOf("disk-growth", root, path)
			: on.folderNames && plain && PLAIN_FOLDER.test(root)
				? idOf("disk-growth", on.box, root, path)
				: idOf("disk-growth", on.box, hashOf(`${root}\u0000${path}`)),
		level: "warn",
		title: !on
			? `${shorten(path)} grew by ${gib(g.delta)}`
			: `${on.folderNames && plain ? path : "A folder"} on ${on.name} grew by ${gib(g.delta)}`,
		detail: g.added
			? `New since the last scan: ${gib(g.after)} on disk.`
			: `${gib(g.before)} to ${gib(g.after)} on disk since the scan before (${Math.round((g.delta / g.before) * 100)} % more).`,
		href:
			on && (!on.folderNames || path.length > MAX_PATH)
				? diskHref(undefined, undefined, on.box)
				: diskGrowthHref(root, path, on?.box),
	};
}

export const growthItems = (
	root: string,
	before: DiskNode,
	after: DiskNode,
	on?: GrowthBox,
): AttentionItem[] => grown(root, before, after).map((g) => growthItem(g, on));

export interface DiskAttentionDeps {
	filesystems: () => Promise<Filesystem[]>;
	store: Pick<DiskStore, "roots" | "history" | "tree">;
	/** The second boxes the Disk app shows, with what the owner calls them now. Absent: there are none. */
	boxes?: () => { id: BoxId; name: string }[];
	onError: (what: string, error: unknown) => void;
	/** Default 60 s. */
	refreshMs?: number;
}

/**
 * Home's items for the Disk app: this server's file system list as last read, and the growth as last worked out, of every computer.
 * That a file system of a second box is nearly full is told by its Activity (`activity/boxes.ts`), which reads them anyway.
 */
export class DiskAttention {
	private full: AttentionItem[] = [];
	private readonly growth = new Map<BoxId, Map<string, Growth[]>>();
	/** One after the other: what an earlier look read must not replace what a later one found. */
	private looking: Promise<void> = Promise.resolve();
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(private readonly deps: DiskAttentionDeps) {}

	/** Without a reader the names a second box chose are left out, as for everybody but the owner's panel. */
	attention(reader: AttentionReader = { panel: false }): AttentionItem[] {
		const boxes = this.deps.boxes?.() ?? [];
		// over all roots of all computers: the largest growth first
		const growth = [...this.growth]
			.flatMap(([box, roots]) => {
				const list = [...roots.values()].flat();
				if (box === "local")
					return list.map((g) => ({ by: g.delta, item: growthItem(g) }));
				const name = boxes.find((b) => b.id === box)?.name;
				// taken off the list since
				if (name === undefined) return [];
				const on = { box, name, folderNames: reader.panel };
				return list.map((g) => ({ by: g.delta, item: growthItem(g, on) }));
			})
			.sort((a, b) => b.by - a.by || (a.item.id < b.item.id ? -1 : 1))
			.slice(0, MAX_GROWTH_ITEMS)
			.map((g) => g.item);
		return [...this.full, ...growth];
	}

	/** Reads the file systems again; a failure keeps what was known. */
	async refreshFilesystems(): Promise<void> {
		try {
			this.full = diskFullItems(await this.deps.filesystems());
		} catch (error) {
			this.deps.onError("the file systems for Home", error);
		}
	}

	/**
	 * Works the growth out again from the last two complete nightly scans of every root (the last two of a NAS share), of one
	 * computer or of all; with `root` of that one alone (reading and comparing two trees is work, and only its scans are new).
	 */
	refreshGrowth(only?: BoxId, root?: string): Promise<void> {
		this.looking = this.looking
			.then(() => this.lookAtGrowth(only, root))
			.catch((error: unknown) =>
				this.deps.onError("the growth of the folders for Home", error),
			);
		return this.looking;
	}

	private async lookAtGrowth(only?: BoxId, root?: string): Promise<void> {
		const boxes: BoxId[] = [
			"local",
			...(this.deps.boxes?.() ?? []).map((b) => b.id),
		];
		for (const box of this.growth.keys())
			if (!boxes.includes(box)) this.growth.delete(box);
		for (const box of only === undefined ? boxes : [only])
			await this.refreshGrowthOf(box, root);
	}

	private async refreshGrowthOf(box: BoxId, only?: string): Promise<void> {
		try {
			const roots = this.deps.store.roots(
				box,
				box === "local" ? undefined : MAX_BOX_ROOTS,
			);
			const known = this.growth.get(box);
			const all = new Map<string, Growth[]>();
			for (const root of roots) {
				if (only !== undefined && root !== only) {
					const kept = known?.get(root);
					if (kept) all.set(root, kept);
					continue;
				}
				// The night against the night before: a scan someone started by hand in between is not one of them. A NAS share
				// is never scanned at night, so for it the last two complete scans are the ones.
				const [latest, before] = this.deps.store
					.history(box, root)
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
				all.set(root, grown(root, a, b));
			}
			this.growth.set(box, all);
		} catch (error) {
			this.deps.onError("the growth of the folders for Home", error);
		}
	}

	/** The scans of these roots are gone. */
	forget(box: BoxId, roots: readonly string[]): void {
		for (const root of roots) this.growth.get(box)?.delete(root);
	}

	/** After a scan of one root of a computer, or (without them) of everything. */
	async refresh(only?: BoxId, root?: string): Promise<void> {
		if (only === undefined || only === "local") await this.refreshFilesystems();
		await this.refreshGrowth(only, root);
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
