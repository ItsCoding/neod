import {
	DISK_LOCAL_FS_TYPES,
	DISK_NAS_FS_TYPES,
	type DiskNode,
	type DiskScanResult,
	NeoError,
} from "@neo/shared";

// What the mock helper answers to `disk.scan`: a believable NUC, the same every time, with the folders the Disk app matches
// owners against (Docker, the machines' disk folder, the stacks, neo's own state). The numbers add up like a real scan
// (a folder is the sum of what is in it and what was pruned), and the mock refuses the way the real helper does.

const MIB = 2 ** 20;
const GIB = 2 ** 30;

const f = (name: string, disk: number, size = disk): DiskNode => ({
	name,
	disk,
	size,
	dir: false,
});

/** A folder: its totals are the sum of its children plus `rest` bytes that were pruned into one `other` node. */
function d(
	name: string,
	children: DiskNode[],
	rest = 0,
	restCount = 3,
): DiskNode {
	const kept = [...children].sort((a, b) => b.disk - a.disk);
	const all = rest > 0 ? [...kept, other(restCount, rest)] : kept;
	return {
		name,
		disk: all.reduce((s, c) => s + c.disk, 0),
		size: all.reduce((s, c) => s + c.size, 0),
		dir: true,
		children: all,
	};
}

function other(count: number, disk: number): DiskNode {
	return {
		name: `${count} smaller items`,
		disk,
		size: disk,
		dir: false,
		other: { count },
	};
}

/** `/var/lib/libvirt` is a file system of its own on the mock host (the Activity mock lists it), so it is not part of `/`. */
function libvirtTree(): DiskNode {
	return d(
		"/var/lib/libvirt",
		[
			d("images", [
				d("neo-vms", [
					f("dev-debian-01-disk0.qcow2", 21 * GIB, 64 * GIB),
					f("win11-desktop-disk0.qcow2", 48 * GIB, 128 * GIB),
					f("haos-disk0.qcow2", 6 * GIB, 32 * GIB),
				]),
			]),
			d("qemu", [], 200 * MIB, 14),
		],
		2 * GIB,
		6,
	);
}

function rootTree(): DiskNode {
	return d(
		"/",
		[
			d("var", [
				d(
					"lib",
					[
						d("docker", [
							d(
								"overlay2",
								[f("e4c1…layer", 9 * GIB), f("b71a…layer", 6 * GIB)],
								22 * GIB,
								41,
							),
							d(
								"volumes",
								[
									f("gluetun_downloads", 12 * GIB),
									f("jellyfin_cache", 5 * GIB),
								],
								3 * GIB,
								6,
							),
							d("buildkit", [], 9 * GIB, 12),
							d("image", [], 1 * GIB, 4),
						]),
						d(
							"neo",
							[
								d("backup-cache", [f("restic-cache", 4 * GIB)], 300 * MIB, 9),
								f("neo.db", 220 * MIB),
								d("notes", [], 90 * MIB, 40),
							],
							160 * MIB,
							11,
						),
					],
					2 * GIB,
				),
				d(
					"log",
					[d("journal", [f("system.journal", 3 * GIB + 512 * MIB)])],
					250 * MIB,
					30,
				),
				d(
					"cache",
					[d("apt", [f("archives", 1 * GIB + 100 * MIB)])],
					120 * MIB,
					8,
				),
			]),
			d("srv", [
				d("stacks", [
					d(
						"gluetun",
						[
							d("downloads", [
								f("debian-13-netinst.iso", 700 * MIB),
								f("movie-night.mkv", 11 * GIB),
							]),
						],
						100 * MIB,
						5,
					),
					d(
						"jellyfin",
						[
							d(
								"config",
								[f("library.db", 1 * GIB + 300 * MIB)],
								600 * MIB,
								20,
							),
						],
						80 * MIB,
						4,
					),
					d("pihole", [], 400 * MIB, 9),
				]),
			]),
			d(
				"usr",
				[d("lib", [], 4 * GIB, 5000), d("share", [], 1 * GIB, 3000)],
				700 * MIB,
				900,
			),
			d("opt", [
				d("neo", [f("node", 480 * MIB), f("app", 300 * MIB)], 120 * MIB, 14),
			]),
			d("home", [d("user", [f(".cache", 1 * GIB + 200 * MIB)], 900 * MIB, 60)]),
		],
		3 * GIB,
		20,
	);
}

/**
 * What a second box keeps on its `/`: other folders than this server's, so that a page or a test that mixes the two up shows it. Its
 * machines are on the same path as here, as on two real servers, and `uptime` is the app its mock Docker runs.
 */
function secondRootTree(): DiskNode {
	return d(
		"/",
		[
			d("var", [
				d(
					"lib",
					[
						d("docker", [d("overlay2", [], 11 * GIB, 23)], 1 * GIB, 5),
						d("libvirt", [
							d("images", [
								d("neo-vms", [
									f("media-server-disk0.qcow2", 38 * GIB, 96 * GIB),
									f("test-lab-disk0.qcow2", 9 * GIB, 32 * GIB),
								]),
							]),
						]),
						d("neo", [], 180 * MIB, 12),
					],
					1 * GIB,
				),
			]),
			d("srv", [d("stacks", [d("uptime", [f("kuma.db", 400 * MIB)])])]),
			d("usr", [], 3 * GIB, 4000),
			d("opt", [d("box-only", [f("dataset.tar", 21 * GIB)])]),
		],
		1 * GIB,
		17,
	);
}

/** The second file system of the mock box, a path this server has none at. */
function secondDataTree(): DiskNode {
	return d(
		"/srv/archive",
		[
			d("photos", [], 210 * GIB, 900),
			d("old-server", [f("image-2024.img", 120 * GIB)]),
		],
		4 * GIB,
		31,
	);
}

function shareTree(name: string): DiskNode {
	return d(
		`/mnt/neo/${name}`,
		[
			d(
				"movies",
				[f("big-feature-2160p.mkv", 58 * GIB), f("another.mkv", 31 * GIB)],
				400 * GIB,
				120,
			),
			d("backups", [
				d("vm", [f("dev-debian-01-20261118.qcow2", 16 * GIB)], 60 * GIB, 8),
			]),
			d("isos", [f("debian-13.1.0-amd64-netinst.iso", 700 * MIB)], 9 * GIB, 11),
		],
		20 * GIB,
		200,
	);
}

export interface MockDiskMount {
	mountPoint: string;
	fstype: string;
	source: string;
	/** Size of the file system, only for the answer's `total` sanity. */
	sizeBytes: number;
}

/** The file systems of the mock's second box: its helper scans them and its Activity lists them. It has no network share. */
export const SECOND_BOX_MOUNTS = [
	{
		mount: "/",
		fstype: "ext4",
		source: "/dev/nvme0n1p2",
		totalBytes: 233 * GIB,
		usedBytes: 89 * GIB,
	},
	{
		mount: "/srv/archive",
		fstype: "xfs",
		source: "/dev/sda1",
		totalBytes: 916 * GIB,
		usedBytes: 341 * GIB,
	},
] as const;

/** `disk.scan` on the mock: `mounts` is the mock's mount table ("/" and the shares that are mounted). */
export function mockDiskScan(
	args: { root: string; allowedNas: string[] },
	mounts: MockDiskMount[],
	aborted: boolean,
	secondBox = false,
): DiskScanResult {
	const never = ["/proc", "/sys", "/dev", "/run"];
	if (never.includes(args.root))
		throw new NeoError("INVALID", "That folder cannot be scanned");
	const mount = mounts.find((m) => m.mountPoint === args.root);
	if (!mount) throw new NeoError("INVALID", "That folder is not a mount point");
	const local = DISK_LOCAL_FS_TYPES.includes(mount.fstype);
	const nas =
		DISK_NAS_FS_TYPES.includes(mount.fstype) &&
		args.allowedNas.includes(args.root);
	if (!local && !nas)
		throw new NeoError("FORBIDDEN", "That mount point cannot be scanned");
	const tree = secondBox
		? args.root === "/"
			? secondRootTree()
			: secondDataTree()
		: args.root === "/"
			? rootTree()
			: args.root === "/var/lib/libvirt"
				? libvirtTree()
				: shareTree(args.root.split("/").at(-1) ?? "share");
	tree.name = args.root;
	const count = (n: DiskNode, key: "dir" | "file"): number =>
		(n.children ?? []).reduce(
			(s, c) => s + count(c, key),
			key === "dir" ? (n.dir ? 1 : 0) : n.dir || n.other ? 0 : 1,
		);
	return {
		root: args.root,
		fsType: mount.fstype,
		device: mount.source,
		total: { disk: tree.disk, size: tree.size },
		files: count(tree, "file"),
		dirs: count(tree, "dir"),
		unreadable: 0,
		skipped: [],
		// a stop that came before the answer: the mock still answers the whole tree, flagged as cut short
		complete: !aborted,
		tree,
	};
}
