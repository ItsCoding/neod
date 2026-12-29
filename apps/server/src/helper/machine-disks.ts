import { open, readdir, readlink } from "node:fs/promises";
import { resolve } from "node:path";

// Which devices of the host the virtual machines and storage pools of libvirt name, read from libvirt's own files and not asked
// of the server: a machine can have a whole disk as its own, and nothing in the list of drives shows that. The helper's /dev is
// private, so links are followed in the host's (/proc/1/root).

const FOLDERS = [
	"/etc/libvirt/qemu",
	"/run/libvirt/qemu",
	"/etc/libvirt/storage",
] as const;
const HOST_ROOT = "/proc/1/root";
const MAX_FILE = 1024 * 1024;
const MAX_LINKS = 40;
const FOLLOW_MS = 5000;

export interface MachineDisksDeps {
	readdir: (dir: string) => Promise<string[]>;
	/** Null when the file cannot be read whole; throws `ENOENT` when it is not there. */
	readText: (path: string) => Promise<string | null>;
	readlink: (path: string) => Promise<string>;
	/** How long one path may take to be followed. */
	timeoutMs?: number;
}

export const defaultMachineDisksDeps = (): MachineDisksDeps => ({
	readdir: (dir) => readdir(dir),
	readText: async (path) => {
		const file = await open(path, "r").catch((error: unknown) => {
			if (code(error) === "ENOENT") throw error;
			return null;
		});
		if (file === null) return null;
		try {
			const buffer = Buffer.alloc(MAX_FILE + 1);
			const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
			return bytesRead > MAX_FILE
				? null
				: buffer.toString("utf8", 0, bytesRead);
		} catch {
			return null;
		} finally {
			await file.close();
		}
	},
	readlink: (path) => readlink(path),
});

const code = (error: unknown): string | undefined =>
	(error as NodeJS.ErrnoException).code;

const ENTITIES: Record<string, string> = {
	"&amp;": "&",
	"&apos;": "'",
	"&quot;": '"',
	"&lt;": "<",
	"&gt;": ">",
};

/**
 * Every `/dev/...` an attribute or an element of the text names, and what a `<source dev=...>` or `<source file=...>` names
 * wherever it is: a link outside `/dev` can lead to a device too.
 */
function named(xml: string): string[] {
	const found = [
		...xml.matchAll(/=(["'])(\/dev\/.*?)\1|>\s*(\/dev\/[^<]*?)\s*</g),
		...xml.matchAll(/<source\b[^>]*?\s(?:dev|file)=(["'])(\/.*?)\1/g),
	].map((m) => m[2] ?? m[3] ?? "");
	return found.map((path) =>
		path.replace(/&(amp|apos|quot|lt|gt);/g, (e) => ENTITIES[e] ?? e),
	);
}

/** The folders of `/sys` for the disks a machine takes by SCSI address, which names no `/dev` path. */
function scsiAddresses(xml: string): string[] {
	const found: string[] = [];
	const devices = xml.matchAll(
		/<hostdev\b[^>]*\btype=(["'])scsi\1[^>]*>([\s\S]*?)<\/hostdev>/g,
	);
	for (const [, , device] of devices) {
		const source = /<source\b[^>]*>([\s\S]*?)<\/source>/.exec(
			device ?? "",
		)?.[1];
		if (source === undefined) continue;
		const value = (name: string) =>
			new RegExp(`\\b${name}=["'](?:scsi_host)?(\\d+)["']`).exec(source)?.[1];
		const parts = [value("name"), value("bus"), value("target"), value("unit")];
		if (parts.every((p) => p !== undefined))
			found.push(`/sys/class/scsi_device/${parts.join(":")}/device/block`);
	}
	return found;
}

/** The devices a machine takes whole, which name no disk: the disks behind them are the machine's. */
interface Passed {
	/** PCI addresses as /sys writes them (`0000:00:17.0`). */
	pci: Set<string>;
	/** USB devices, by vendor and product or by bus and device number. */
	usb: { vendor?: number; product?: number; bus?: number; device?: number }[];
}

/** Adds what the text passes through; false when one of them is not named in full. */
function passedThrough(xml: string, into: Passed): boolean {
	const devices = xml.matchAll(
		/<hostdev\b[^>]*\btype=(["'])(pci|usb)\1[^>]*>([\s\S]*?)<\/hostdev>/g,
	);
	for (const [, , type, device] of devices) {
		const source = /<source\b[^>]*>([\s\S]*?)<\/source>/.exec(
			device ?? "",
		)?.[1];
		if (source === undefined) return false;
		const value = (element: string, name: string): number | undefined => {
			const text = new RegExp(
				`<${element}\\b[^>]*?\\s${name}=["'](0x[0-9a-fA-F]+|\\d+)["']`,
			).exec(source)?.[1];
			return text === undefined ? undefined : Number(text);
		};
		if (type === "pci") {
			const domain = value("address", "domain") ?? 0;
			const bus = value("address", "bus");
			const slot = value("address", "slot");
			const fn = value("address", "function");
			if (bus === undefined || slot === undefined || fn === undefined)
				return false;
			const hex = (n: number, width: number) =>
				n.toString(16).padStart(width, "0");
			into.pci.add(
				`${hex(domain, 4)}:${hex(bus, 2)}:${hex(slot, 2)}.${fn.toString(16)}`,
			);
		} else {
			const usb = {
				vendor: value("vendor", "id"),
				product: value("product", "id"),
				bus: value("address", "bus"),
				device: value("address", "device"),
			};
			const byKind = usb.vendor !== undefined && usb.product !== undefined;
			const byAddress = usb.bus !== undefined && usb.device !== undefined;
			if (!byKind && !byAddress) return false;
			into.usb.push(usb);
		}
	}
	return true;
}

/** Whether a disk of /sys/block is behind one of the passed devices. Throws when a USB disk cannot say what it is. */
async function isPassed(
	name: string,
	passed: Passed,
	deps: MachineDisksDeps,
): Promise<boolean> {
	const way = (await deps.readlink(`/sys/block/${name}`)).split("/");
	// An NVMe disk of a multipath subsystem hangs beside the PCI bus in /sys: which device is above it is not told there.
	if (
		passed.pci.size > 0 &&
		way.some((s) => passed.pci.has(s) || s === "nvme-subsystem")
	)
		return true;
	// the USB device is the folder above its interface (`2-1.3` above `2-1.3:1.0`)
	const face = way.findIndex((s) => /^\d+-[\d.]+:\d+\.\d+$/.test(s));
	if (passed.usb.length === 0 || face < 1) return false;
	const device = `/sys/${way
		.slice(0, face)
		.filter((s) => s !== "..")
		.join("/")}`;
	const read = async (file: string, radix: number): Promise<number> => {
		const text = await deps.readText(`${device}/${file}`);
		const value = Number.parseInt(text?.trim() ?? "", radix);
		if (Number.isNaN(value))
			throw new Error("the USB device is not to be read");
		return value;
	};
	const is = {
		vendor: await read("idVendor", 16),
		product: await read("idProduct", 16),
		bus: await read("busnum", 10),
		device: await read("devnum", 10),
	};
	return passed.usb.some(
		(u) =>
			(u.vendor === is.vendor && u.product === is.product) ||
			(u.bus === is.bus && u.device === is.device),
	);
}

/**
 * The device a path ends at, in the host's own view; null for text that is no path to one. Throws when it cannot be seen.
 * One name at a time: a link to an absolute path, anywhere on the way, starts again at the host's root.
 */
async function follow(
	path: string,
	deps: MachineDisksDeps,
): Promise<string | null> {
	const names = path.split("/");
	let at = "/";
	let links = 0;
	for (let name = names.shift(); name !== undefined; name = names.shift()) {
		const next = resolve(at, name);
		if (next === at) continue;
		if (name === "..") {
			at = next;
			continue;
		}
		let target: string;
		try {
			target = await deps.readlink(`${HOST_ROOT}${next}`);
		} catch (error) {
			// Not a link.
			if (code(error) === "EINVAL") {
				at = next;
				continue;
			}
			// Not there (a disk that is away): what is left stays as it is written.
			if (code(error) === "ENOENT") return resolve(next, ...names);
			// Text of the file that only starts like a path (a title, say).
			if (code(error) === "ENOTDIR" || code(error) === "ENAMETOOLONG")
				return null;
			throw error;
		}
		links += 1;
		if (links > MAX_LINKS) throw new Error("too many links");
		if (target.startsWith("/")) at = "/";
		names.unshift(...target.split("/"));
	}
	return at;
}

/** Paths still being followed. One on a share that does not answer stays here and is not asked a second time. */
const following = new Map<string, Promise<string | null>>();

/** `follow`, given up on after a while: whoever waits for the drives is not held by a share that is away. */
async function followInTime(
	path: string,
	deps: MachineDisksDeps,
): Promise<string | null> {
	let found = following.get(path);
	if (found === undefined) {
		found = follow(path, deps).finally(() => following.delete(path));
		following.set(path, found);
	}
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			found,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("no answer")),
					deps.timeoutMs ?? FOLLOW_MS,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** The devices the machines name, links followed; null when that cannot be told. */
export async function readMachineDisks(
	deps: MachineDisksDeps = defaultMachineDisksDeps(),
): Promise<string[] | null> {
	const paths = new Set<string>();
	const addresses = new Set<string>();
	const passed: Passed = { pci: new Set(), usb: [] };
	/** The names in a folder; none when it is not there. */
	const list = async (folder: string): Promise<string[]> => {
		try {
			return await deps.readdir(folder);
		} catch (error) {
			if (code(error) === "ENOENT") return [];
			throw error;
		}
	};
	try {
		for (const folder of FOLDERS) {
			for (const name of await list(folder)) {
				if (!name.endsWith(".xml")) continue;
				let xml: string | null;
				try {
					xml = await deps.readText(`${folder}/${name}`);
				} catch (error) {
					// A machine that stopped since the listing.
					if (code(error) === "ENOENT") continue;
					throw error;
				}
				if (xml === null) return null;
				for (const path of named(xml)) paths.add(path);
				for (const address of scsiAddresses(xml)) addresses.add(address);
				if (!passedThrough(xml, passed)) return null;
			}
		}
		const devices = new Set<string>();
		for (const path of paths) {
			const device = await followInTime(path, deps);
			if (device !== null) devices.add(device);
		}
		for (const address of addresses)
			for (const name of await list(address)) devices.add(`/dev/${name}`);
		if (passed.pci.size > 0 || passed.usb.length > 0)
			for (const name of await list("/sys/block"))
				if (await isPassed(name, passed, deps)) devices.add(`/dev/${name}`);
		return [...devices];
	} catch {
		return null;
	}
}
