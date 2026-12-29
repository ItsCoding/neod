import { z } from "zod";
import { BoxId } from "./ids.js";
import { NormalisedAbsolutePath } from "./terminal.js";

// The Disk app (docs/superpowers/specs/2026-11-26-disk-app-design.md): the pruned size tree the root helper's `disk.scan`
// returns, the file systems list, and the numbers both sides agree on. The helper validates its arguments with
// `DiskScanArgs` and the server validates the answer with `DiskScanResult` before anything is stored.

const MIB = 2 ** 20;

/**
 * File systems the helper walks without being told to: the local ones of the spec (3). The Disk app only offers the ones the
 * host's file system list shows (`LOCAL_FS` of the activity facts), which has no vfat: `/boot/efi` is not scanned (docs/disk.md).
 */
export const DISK_LOCAL_FS_TYPES: readonly string[] = [
	"ext4",
	"xfs",
	"btrfs",
	"vfat",
	"f2fs",
];
/** Network file systems the helper walks only when the caller lists the mount point in `allowedNas` too. */
export const DISK_NAS_FS_TYPES: readonly string[] = ["nfs", "nfs4", "cifs"];

/** Time caps of one walk (spec 3): a local file system 30 minutes, a NAS share 2 hours. */
export const DISK_SCAN_LOCAL_MAX_MS = 30 * 60_000;
export const DISK_SCAN_NAS_MAX_MS = 2 * 60 * 60_000;
/** The kill timer of the helper request: the longest walk plus the time to stop and answer. */
export const DISK_SCAN_OP_TIMEOUT_MS = DISK_SCAN_NAS_MAX_MS + 10 * 60_000;

/** A pruned tree has at most this many nodes (so one result stays far below the helper's answer limit). */
export const DISK_MAX_NODES = 50_000;
/** At most this many children are kept per folder, largest first; the rest is one `other` node. */
export const DISK_MAX_CHILDREN = 50;
/** A node is kept when it holds at least `max(64 MiB, 0.05 % of the file system)`. */
export const DISK_MIN_KEEP_BYTES = 64 * MIB;
export const DISK_KEEP_FRACTION = 0.0005;
/** The deepest folder level the walk keeps as nodes; below it the folder is one node with its totals. */
export const DISK_MAX_DEPTH = 128;
/** Finished scans kept per root. */
export const DISK_KEEP_SCANS = 30;

/**
 * One file or folder of a pruned tree. `disk` is the allocated bytes (blocks * 512), `size` the apparent size, so a sparse
 * file shows both. A folder carries its children (largest first); `other` marks the sum of the entries that were pruned.
 */
export interface DiskNode {
	name: string;
	disk: number;
	size: number;
	dir: boolean;
	other?: { count: number };
	children?: DiskNode[];
}

const Bytes = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const DiskNode: z.ZodType<DiskNode> = z.lazy(() =>
	z.strictObject({
		name: z.string().max(1024),
		disk: Bytes,
		size: Bytes,
		dir: z.boolean(),
		other: z.strictObject({ count: Bytes }).optional(),
		children: z
			.array(DiskNode)
			.max(DISK_MAX_CHILDREN + 1)
			.optional(),
	}),
);

/** The nodes of a tree, the root included. Iterative: a deep tree must not overflow the stack. */
export function countDiskNodes(tree: DiskNode): number {
	let count = 0;
	const todo: DiskNode[] = [tree];
	for (let node = todo.pop(); node !== undefined; node = todo.pop()) {
		count += 1;
		if (node.children) for (const child of node.children) todo.push(child);
	}
	return count;
}

export const DiskScanResult = z
	.strictObject({
		root: z.string().max(4096),
		fsType: z.string().max(64),
		device: z.string().max(4096),
		total: z.strictObject({ disk: Bytes, size: Bytes }),
		/** Entries that are not folders, and folders. */
		files: Bytes,
		dirs: Bytes,
		/** Folders that could not be read (permission denied, a root-squashed share); the walk went on. */
		unreadable: Bytes,
		/**
		 * Mount points below the root that the walk did not enter (at most 100; the kernel's own /proc, /sys, /dev and /run are
		 * not listed). Their size is not in `total`, so a gap between the file system's used space and the total is explained here.
		 */
		skipped: z.array(z.string().max(4096)).max(100).default([]),
		/** False when the time cap or a stop ended the walk: the tree is what was seen until then. */
		complete: z.boolean(),
		tree: DiskNode,
	})
	.refine((r) => countDiskNodes(r.tree) <= DISK_MAX_NODES, {
		message: `the tree has more than ${DISK_MAX_NODES} nodes`,
	});
export type DiskScanResult = z.infer<typeof DiskScanResult>;

/** `disk.scan`: the helper checks `root` against its own mount table; `allowedNas` are the share mount points neo manages. */
export const DiskScanArgs = z.strictObject({
	root: NormalisedAbsolutePath,
	maxMs: z.number().int().min(1000).max(DISK_SCAN_NAS_MAX_MS),
	allowedNas: z.array(NormalisedAbsolutePath).max(100),
});
export type DiskScanArgs = z.infer<typeof DiskScanArgs>;

/** One local file system or NAS mount with its space (the Disk app's Overview). */
export const Filesystem = z.object({
	mount: z.string().max(4096),
	device: z.string().max(4096),
	fsType: z.string().max(64),
	kind: z.enum(["local", "nas"]),
	sizeBytes: Bytes,
	usedBytes: Bytes,
	freeBytes: Bytes,
	usedPercent: z.number().min(0).max(100),
});
export type Filesystem = z.infer<typeof Filesystem>;

// ---- the router's inputs and answers ----

const ScanId = z.number().int().positive();

/** The computer that is meant. Absent: this server, as before there were others. */
const Box = BoxId.optional();
export const DiskBoxInput = z.strictObject({ box: Box });
export type DiskBoxInput = z.infer<typeof DiskBoxInput>;

export const DiskRootInput = z.strictObject({
	box: Box,
	root: NormalisedAbsolutePath,
});
export const DiskNodeInput = z.strictObject({
	scanId: ScanId,
	path: NormalisedAbsolutePath,
	/** Levels below the folder (default 1; the sunburst asks for up to 4 so one request draws its rings). */
	depth: z.number().int().min(1).max(4).optional(),
});
export const DiskCompareInput = z.strictObject({
	box: Box,
	root: NormalisedAbsolutePath,
	fromScanId: ScanId,
	toScanId: ScanId,
	path: NormalisedAbsolutePath,
});
export const DiskOwnersInput = z.strictObject({
	box: Box,
	paths: z.array(NormalisedAbsolutePath).min(1).max(100),
});
/** No root: every local file system of that computer. */
export const DiskScanStartInput = z.strictObject({
	box: Box,
	root: NormalisedAbsolutePath.optional(),
});

/** A scan without its tree. */
export const DiskScanInfo = z.object({
	id: ScanId,
	root: z.string(),
	kind: z.enum(["local", "nas"]),
	startedAt: z.number().int().nonnegative(),
	finishedAt: z.number().int().nonnegative().nullable(),
	state: z.enum(["running", "done", "incomplete", "failed"]),
	totalDisk: Bytes,
	totalSize: Bytes,
	files: Bytes,
	dirs: Bytes,
	unreadable: Bytes,
	/** Mount points the walk did not enter: their size is not in `totalDisk`. */
	skipped: z.array(z.string()),
	error: z.string().nullable(),
});
export type DiskScanInfo = z.infer<typeof DiskScanInfo>;

/** An earlier scan of a root that has a tree: what the growth is measured against. */
export const DiskHistoryEntry = z.object({
	id: ScanId,
	startedAt: z.number().int().nonnegative(),
	finishedAt: z.number().int().nonnegative(),
	state: z.enum(["done", "incomplete"]),
	totalDisk: Bytes,
});
export type DiskHistoryEntry = z.infer<typeof DiskHistoryEntry>;

/** A folder or file of a scan one level down, with the scan it is from. */
export const DiskNodeResult = z.object({ scan: DiskScanInfo, node: DiskNode });
export type DiskNodeResult = z.infer<typeof DiskNodeResult>;

/** What changed under one path between two scans of a root. */
export const DiskDelta = z.object({
	path: z.string(),
	name: z.string(),
	before: Bytes,
	after: Bytes,
	delta: z.number().int(),
	status: z.enum(["added", "removed", "changed"]),
});
export type DiskDelta = z.infer<typeof DiskDelta>;

/** Who uses a folder (Docker, a stack, a machine, neo itself), with the page of the app that owns it. */
export const DiskOwner = z.object({
	kind: z.enum(["container", "stack", "machine", "machine-pool", "neo"]),
	stack: z.string().optional(),
	service: z.string().optional(),
	container: z.string().optional(),
	machine: z.string().optional(),
	area: z.string().optional(),
	target: z.string().optional(),
	rw: z.boolean().optional(),
	planned: z.boolean().optional(),
	link: z.string(),
});
export type DiskOwner = z.infer<typeof DiskOwner>;

/**
 * The address of the Disk app: `/disk` is the Overview, `/disk/space/<root>` the Space view of a root and
 * `/disk/space/<root>/<path>` a folder of it, each name one percent-encoded segment. Home's links may carry no query but
 * `?box=<id>`, a second box (`AttentionItem.href`), so a root and a path travel in the address itself.
 */
const segment = (value: string): string =>
	encodeURIComponent(value).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
	);

export function diskHref(root?: string, path?: string, box?: BoxId): string {
	const query = box === undefined || box === "local" ? "" : `?box=${box}`;
	if (root === undefined) return `/disk${query}`;
	return path === undefined
		? `/disk/space/${segment(root)}${query}`
		: `/disk/space/${segment(root)}/${segment(path)}${query}`;
}
/** The folder that grew, in the Space view of its root. */
export const diskGrowthHref = (
	root: string,
	path: string,
	box?: BoxId,
): string => diskHref(root, path, box);

/**
 * The characters that must not steer a text shown to the owner (a folder name in a progress line or a job message): the C0
 * controls (line breaks too), DEL, the C1 controls, the line and paragraph separators, the bidi marks (ALM, LRM, RLM) and
 * the bidi embeddings, overrides and isolates. One predicate for the helper that cuts the name and the job that shows it.
 */
export const isControlChar = (c: number): boolean =>
	c <= 0x1f ||
	(c >= 0x7f && c <= 0x9f) ||
	c === 0x061c ||
	c === 0x200e ||
	c === 0x200f ||
	c === 0x2028 ||
	c === 0x2029 ||
	(c >= 0x202a && c <= 0x202e) ||
	(c >= 0x2066 && c <= 0x2069);

/**
 * What a running walk reports about itself now and then (the helper sends it as a progress line before its answer): the bytes
 * (disk use) and entries (files and folders) counted so far and the top-level folder it is in. Names are cut short.
 */
export const DISK_PROGRESS_FOLDER_CHARS = 300;
export const DiskScanProgress = z.strictObject({
	bytes: Bytes,
	entries: Bytes,
	folder: z.string().max(DISK_PROGRESS_FOLDER_CHARS),
});
export type DiskScanProgress = z.infer<typeof DiskScanProgress>;
