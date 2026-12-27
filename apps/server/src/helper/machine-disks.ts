import { open, readdir, readlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";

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

export interface MachineDisksDeps {
	readdir: (dir: string) => Promise<string[]>;
	/** Null when the file cannot be read whole; throws `ENOENT` when it is not there. */
	readText: (path: string) => Promise<string | null>;
	readlink: (path: string) => Promise<string>;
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
 * Every `/dev/...` an attribute or an element of the text names, and what a `<source dev=...>` names wherever it is: a link
 * outside `/dev` can lead to a device too.
 */
function named(xml: string): string[] {
	const found = [
		...xml.matchAll(/=(["'])(\/dev\/.*?)\1|>\s*(\/dev\/[^<]*?)\s*</g),
		...xml.matchAll(/<source\b[^>]*?\sdev=(["'])(\/.*?)\1/g),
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

/** The device a path ends at; null for text that is no path to one. Throws when it cannot be seen. */
async function follow(
	path: string,
	deps: MachineDisksDeps,
): Promise<string | null> {
	let at = path;
	for (let links = 0; links < 8; links += 1) {
		let target: string;
		try {
			target = await deps.readlink(`${HOST_ROOT}${at}`);
		} catch (error) {
			// Not a link, or not there (a disk that is away).
			if (code(error) === "EINVAL" || code(error) === "ENOENT") return at;
			// Text of the file that only starts like a path (a title, say).
			if (code(error) === "ENOTDIR" || code(error) === "ENAMETOOLONG")
				return null;
			throw error;
		}
		at = resolve(dirname(at), target);
	}
	throw new Error("too many links");
}

/** The devices the machines name, links followed; null when that cannot be told. */
export async function readMachineDisks(
	deps: MachineDisksDeps = defaultMachineDisksDeps(),
): Promise<string[] | null> {
	const paths = new Set<string>();
	const addresses = new Set<string>();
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
			}
		}
		const devices = new Set<string>();
		for (const path of paths) {
			const device = await follow(path, deps);
			if (device !== null) devices.add(device);
		}
		for (const address of addresses)
			for (const name of await list(address)) devices.add(`/dev/${name}`);
		return [...devices];
	} catch {
		return null;
	}
}
