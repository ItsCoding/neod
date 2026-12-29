import { lstat, open, readdir } from "node:fs/promises";
import { dirname, extname, posix } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DATA_DISKS_ROOT,
	DISK_FILE_THERE,
	dataDiskPath,
	MACHINE_DISK_FETCH_TIMEOUT_MS,
	type MachineDiskFetchArgs,
	type MachineDiskLook,
	NeoError,
	poolOfPlace,
	VM_POOL_DIR,
	vmPoolDir,
} from "@neo/shared";
import { copyKey, type DriveKit, slotKey } from "./drive-kit.js";
import {
	DiskFetchAnswer,
	type DiskFetchRequest,
} from "./machine-disk-child.js";
import type { OpContext, OpsModule } from "./ops.js";

// `machine.disk.look` and `machine.disk.fetch`: the disk of a machine that lies in a folder neod does not keep (a file under /mnt, made
// by hand, owned by libvirt) is looked at, and copied to a place of neod. Its rules, all looked at here as root and not taken from the
// server:
//  - the caller names a machine, its UUID and a disk of it; the path comes from libvirt's own definition file;
//  - the disk is a plain file (no device, no volume of a pool), without a base image, that machine's alone: no other definition and no
//    running machine names it, under any name;
//  - it does not lie in a folder of neod or of the system, and no link is on the way to it;
//  - for the copy the machine is off, without a saved state and without snapshots, and still is when the copy is done;
//  - the bytes are read and written by a child (machine-disk-child.ts) in a unit whose only writable folder is the place.
// The old file is never written, renamed or removed. Neither is in `AGENT_HELPER_OPS`.

const DEFINED = "/etc/libvirt/qemu";
const RUNNING = "/run/libvirt/qemu";
const SAVED = "/var/lib/libvirt/qemu/save";
const POOLS = "/etc/libvirt/storage";
const SNAPSHOTS = "/var/lib/libvirt/qemu/snapshot";
/** What fits into the one argument the child is told its work in, with room to spare. */
const MAX_REQUEST = 100 * 1024;
const MAX_XML = 4 * 1024 * 1024;
const HOST_ROOT = "/proc/1/root";
const PROGRESS_MS = 2000;

/** Folders whose files are no disk of a machine, whatever a definition says: neod's own, and the system's. */
const NOT_FROM = [
	"/boot",
	"/dev",
	"/etc",
	"/opt/neo",
	"/proc",
	"/run",
	"/sys",
	"/usr",
	"/var/lib/containerd",
	"/var/lib/docker",
	"/var/lib/neo",
	"/var/lib/libvirt/images/neo-iso",
	"/var/lib/libvirt/qemu",
	VM_POOL_DIR,
];

export interface MachineDiskFetchDeps {
	readdir: (dir: string) => Promise<string[]>;
	/** Null when there is no such file; throws when it cannot be read whole. */
	readText: (path: string) => Promise<string | null>;
	/** What a file takes on its disk now; null when it is not there. In the host's own view. */
	written: (path: string) => Promise<number | null>;
	/** Refuses while an update or a restore of neod runs on the host. */
	hostBusy: () => Promise<void>;
	node: string;
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

export const defaultMachineDiskFetchDeps = (
	hostBusy: () => Promise<void>,
): MachineDiskFetchDeps => ({
	readdir: (dir) =>
		readdir(dir).catch((error) => {
			if (codeOf(error) === "ENOENT") return [];
			throw error;
		}),
	readText: async (path) => {
		const file = await open(path, "r").catch((error) => {
			if (codeOf(error) === "ENOENT") return null;
			throw error;
		});
		if (!file) return null;
		try {
			const buffer = Buffer.alloc(MAX_XML + 1);
			let got = 0;
			for (;;) {
				const { bytesRead } = await file.read(
					buffer,
					got,
					buffer.length - got,
					got,
				);
				got += bytesRead;
				if (bytesRead === 0 || got === buffer.length) break;
			}
			if (got > MAX_XML) throw new Error("the definition is too large");
			return buffer.toString("utf8", 0, got);
		} finally {
			await file.close();
		}
	},
	written: (path) =>
		lstat(`${HOST_ROOT}${path}`).then(
			(info) => info.blocks * 512,
			() => null,
		),
	hostBusy,
	node: process.execPath,
});

const CHILD_SCRIPT = fileURLToPath(
	new URL(
		`./machine-disk-child${extname(fileURLToPath(import.meta.url))}`,
		import.meta.url,
	),
);

const ENTITIES: Record<string, string> = {
	amp: "&",
	apos: "'",
	quot: '"',
	lt: "<",
	gt: ">",
};
const plain = (text: string): string =>
	text.replace(
		/&(amp|apos|quot|lt|gt);/g,
		(all, name) => ENTITIES[name] ?? all,
	);

const attr = (tag: string, name: string): string | null => {
	const found = new RegExp(`\\s${name}=(["'])(.*?)\\1`, "s").exec(tag);
	return found ? plain(found[2] ?? "") : null;
};
const tagOf = (xml: string, name: string): string | null =>
	new RegExp(`<${name}\\b[^>]*>`, "s").exec(xml)?.[0] ?? null;
const textOf = (xml: string, name: string): string | null => {
	const found = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml);
	return found ? plain(found[1] ?? "") : null;
};

/** Until none is left: what stood around one may read as another. */
const withoutComments = (xml: string): string => {
	let left = xml;
	let before: string;
	do {
		before = left;
		left = left.replace(/<!--[\s\S]*?-->/g, "");
	} while (left !== before);
	return left;
};

/** What libvirt itself wrote, without the parts a user can put any text into. */
const definitionOf = (xml: string): string =>
	withoutComments(xml)
		.replace(/<metadata\b[\s\S]*?<\/metadata>/g, "")
		.replace(/<(title|description)\b[\s\S]*?<\/\1>/g, "");

/** A pool as libvirt names them; one with any other name gives no path. */
const POOL = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/;

/**
 * Every file and device the disks of a definition name, their base images too. A volume of a pool is the file of that name in the
 * pool's folder (`folderOf`); a pool that is gone holds nothing.
 */
const filesIn = async (
	xml: string,
	folderOf: (pool: string) => Promise<string | null>,
): Promise<string[]> => {
	const found: string[] = [];
	for (const [tag] of definitionOf(xml).matchAll(/<source\b[^>]*>/g)) {
		const pool = attr(tag, "pool");
		const volume = attr(tag, "volume");
		const folder = pool && volume ? await folderOf(pool) : null;
		const path =
			attr(tag, "file") ??
			attr(tag, "dev") ??
			(folder ? posix.join(folder, volume ?? "") : null);
		if (path?.startsWith("/")) found.push(path);
	}
	return found;
};

const REFUSALS: Record<
	Extract<DiskFetchAnswer, { ok: false }>["refusal"],
	string
> = {
	link: "There is a link on the way to the disk's file, so neod does not follow it. Point the machine at the real path first.",
	missing: "The disk's file is not there. Is its drive connected?",
	"not-a-file": "The disk is not a plain file, so neod cannot copy it",
	twin: "The disk's file has a second name (a hard link). Remove the other name first.",
	shared: "Another machine uses the same file",
	"not-mounted": "The disk is not connected, or it can only be read now",
	exists: DISK_FILE_THERE,
	"no-room": "There is not enough room for the disk at that place",
	changed: "The disk's file changed while it was copied. Try again.",
	stopped: "The copy was stopped",
};

export function createMachineDiskFetchModule(
	kit: DriveKit,
	deps: MachineDiskFetchDeps,
): OpsModule {
	type Args = Pick<MachineDiskFetchArgs, "name" | "uuid" | "target">;

	/** The folder of a pool, by libvirt's own file. */
	const folderOf = async (pool: string): Promise<string | null> => {
		if (!POOL.test(pool)) return null;
		const text = await deps.readText(`${POOLS}/${pool}.xml`);
		return text === null ? null : textOf(definitionOf(text), "path");
	};

	/** The disk as the machine's definition has it, and what every other machine names. */
	async function find(args: Args): Promise<{
		path: string;
		format: "qcow2" | "raw";
		others: string[];
		/** The whole definition, to see later that it is still this one. */
		xml: string;
	}> {
		const file = `${DEFINED}/${args.name}.xml`;
		const xml = await deps.readText(file);
		if (xml === null)
			throw new NeoError("NOT_FOUND", `There is no machine ${args.name}`);
		const own = definitionOf(xml);
		if (
			textOf(own, "name") !== args.name ||
			textOf(own, "uuid")?.toLowerCase() !== args.uuid.toLowerCase()
		)
			throw new NeoError("CONFLICT", `${args.name} is a different machine now`);
		const disks = [...own.matchAll(/<disk\b[^>]*>[\s\S]*?<\/disk>/g)].filter(
			([disk]) => attr(tagOf(disk, "target") ?? "", "dev") === args.target,
		);
		const disk = disks[0]?.[0];
		if (!disk || disks.length !== 1)
			throw new NeoError(
				"NOT_FOUND",
				`${args.name} has no disk ${args.target}`,
			);
		const head = tagOf(disk, "disk") ?? "";
		const path = attr(tagOf(disk, "source") ?? "", "file");
		const format = attr(tagOf(disk, "driver") ?? "", "type");
		const device = attr(head, "device") ?? "disk";
		if (attr(head, "type") !== "file" || device !== "disk" || !path)
			throw new NeoError("CONFLICT", REFUSALS["not-a-file"]);
		if (format !== "qcow2" && format !== "raw")
			throw new NeoError(
				"CONFLICT",
				"neod can copy disks in the formats qcow2 and raw",
			);
		if (
			/<(readonly|shareable|mirror)\b/.test(disk) ||
			/<backingStore\b[^>]*[^/]>/.test(disk)
		)
			throw new NeoError(
				"CONFLICT",
				"The disk is read-only, shared or leans on another file, so neod cannot copy it",
			);
		// the new place would get the file without them: a guest that suddenly sees encrypted or shifted data may format the disk
		if (/<(encryption|slices)\b/.test(disk))
			throw new NeoError(
				"CONFLICT",
				"libvirt encrypts this disk itself, or uses only a part of its file, so neod cannot copy it",
			);
		if (
			!path.startsWith("/") ||
			posix.normalize(path) !== path ||
			NOT_FROM.some((dir) => path === dir || path.startsWith(`${dir}/`)) ||
			new RegExp(`^${DATA_DISKS_ROOT}/[^/]+/neod(/|$)`).test(path)
		)
			throw new NeoError(
				"CONFLICT",
				"The disk's file lies in a folder of neod or of the system, so neod does not copy it",
			);
		const others = new Set<string>();
		for (const folder of [DEFINED, RUNNING])
			for (const name of await deps.readdir(folder)) {
				if (!name.endsWith(".xml") || name === `${args.name}.xml`) continue;
				const text = await deps.readText(`${folder}/${name}`);
				// one that stopped since the listing
				if (text !== null)
					for (const f of await filesIn(text, folderOf)) others.add(f);
			}
		// a second disk of the same machine is another user of the file, too
		const mine = (await filesIn(xml, folderOf)).filter((f) => f === path);
		if (others.has(path) || mine.length !== 1)
			throw new NeoError("CONFLICT", REFUSALS.shared);
		return { path, format, others: [...others], xml };
	}

	async function requireOff(name: string): Promise<void> {
		if ((await deps.readText(`${RUNNING}/${name}.xml`)) !== null)
			throw new NeoError("CONFLICT", `${name} is running. Shut it down first.`);
		if ((await deps.readdir(SAVED)).includes(`${name}.save`))
			throw new NeoError(
				"CONFLICT",
				`${name} has a saved state. Start it and shut it down once.`,
			);
		if ((await deps.readdir(`${SNAPSHOTS}/${name}`)).length > 0)
			throw new NeoError(
				"CONFLICT",
				`${name} has snapshots. Delete them first.`,
			);
	}

	async function child(
		scope: string,
		request: DiskFetchRequest,
		writable: string | null,
		timeoutMs: number,
	): Promise<Extract<DiskFetchAnswer, { ok: true }>> {
		const told = JSON.stringify(request);
		if (Buffer.byteLength(told) > MAX_REQUEST)
			throw new NeoError(
				"CONFLICT",
				"The machines of this server use more disk files than neod can compare this one with, so it does not copy it",
			);
		const out = await kit.unit(scope, {
			kind: writable ? "write" : "read",
			file: deps.node,
			args: [CHILD_SCRIPT, told],
			capture: true,
			properties: [
				"ProtectSystem=strict",
				// a disk can lie in somebody's home folder: it is read there, never written
				"ProtectHome=read-only",
				"CapabilityBoundingSet=CAP_DAC_READ_SEARCH",
				"DevicePolicy=closed",
				"MemoryMax=1G",
				...(writable ? [`ReadWritePaths=${writable}`] : []),
			],
			timeoutMs,
			maxOutputBytes: 128 * 1024,
			label: "disk copy",
		});
		let answer: DiskFetchAnswer | null = null;
		if (out.code === 0)
			try {
				answer = DiskFetchAnswer.parse(JSON.parse(out.stdout));
			} catch {
				answer = null;
			}
		if (!answer)
			throw new NeoError("UNAVAILABLE", "neod could not read the disk's file");
		if (!answer.ok) throw new NeoError("CONFLICT", REFUSALS[answer.refusal]);
		return answer;
	}

	return {
		unitNames: [],
		ops: {
			async "machine.disk.look"(args): Promise<MachineDiskLook> {
				const { path, format, others } = await find(args);
				const found = await child(
					`machine:${args.name}`,
					{ action: "look", path, others, head: format === "qcow2" },
					null,
					45_000,
				);
				return {
					path,
					format,
					bytes: found.bytes,
					allocatedBytes: found.allocatedBytes,
					head: found.head ?? "",
					stamp: found.stamp,
				};
			},

			async "machine.disk.fetch"(args, ctx?: OpContext) {
				await deps.hostBusy();
				// The disk is not taken out of use while this writes to it (`copyKey`), and not written to while it is taken out. All
				// else that happens on it goes on: a copy can take hours, and other machines start there meanwhile.
				const place = args.place;
				if (place !== "system") kit.requireFree(slotKey(place));
				const key = place === "system" ? "system" : copyKey(place);
				return kit.exclusive(`${key}:${args.name}`, async () => {
					await requireOff(args.name);
					const { path, others, xml } = await find(args);
					const dir = vmPoolDir(poolOfPlace(args.place));
					const to = `${dir}/${args.volume}`;
					const timer = setInterval(() => {
						void deps.written(to).then((bytes) => {
							if (bytes !== null) ctx?.progress?.({ writtenBytes: bytes });
						});
					}, PROGRESS_MS);
					timer.unref();
					let done: Extract<DiskFetchAnswer, { ok: true }>;
					try {
						done = await child(
							`machine:${args.name}`,
							{
								action: "copy",
								path,
								others,
								to,
								mount:
									args.place === "system" ? null : dataDiskPath(args.place),
							},
							dirname(to),
							MACHINE_DISK_FETCH_TIMEOUT_MS - 60_000,
						);
					} finally {
						clearInterval(timer);
					}
					// the child saw that the file did not change; that the machine did not change is seen here
					await requireOff(args.name);
					if ((await deps.readText(`${DEFINED}/${args.name}.xml`)) !== xml)
						throw new NeoError(
							"CONFLICT",
							`${args.name} was changed while its disk was copied. Try again.`,
						);
					return {
						path,
						bytes: done.bytes,
						sha256: done.sha256 ?? "",
						stamp: done.stamp,
					};
				});
			},
		},
	};
}
