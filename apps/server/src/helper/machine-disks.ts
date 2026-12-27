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
	/** Null when the file cannot be read whole. */
	readText: (path: string) => Promise<string | null>;
	readlink: (path: string) => Promise<string>;
}

export const defaultMachineDisksDeps = (): MachineDisksDeps => ({
	readdir: (dir) => readdir(dir),
	readText: async (path) => {
		const file = await open(path, "r").catch(() => null);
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

/** Every `/dev/...` an attribute or an element of the text names. */
function named(xml: string): string[] {
	return [
		...xml.matchAll(/=(["'])(\/dev\/.*?)\1|>\s*(\/dev\/[^<]*?)\s*</g),
	].map((m) =>
		(m[2] ?? m[3] ?? "").replace(
			/&(amp|apos|quot|lt|gt);/g,
			(e) => ENTITIES[e] ?? e,
		),
	);
}

/** The device a path ends at. Throws when that cannot be seen. */
async function follow(path: string, deps: MachineDisksDeps): Promise<string> {
	let at = path;
	for (let links = 0; links < 8; links += 1) {
		let target: string;
		try {
			target = await deps.readlink(`${HOST_ROOT}${at}`);
		} catch (error) {
			// Not a link, or not there (a disk that is away).
			if (code(error) === "EINVAL" || code(error) === "ENOENT") return at;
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
	try {
		for (const folder of FOLDERS) {
			let names: string[];
			try {
				names = await deps.readdir(folder);
			} catch (error) {
				if (code(error) === "ENOENT") continue;
				throw error;
			}
			for (const name of names) {
				if (!name.endsWith(".xml")) continue;
				const xml = await deps.readText(`${folder}/${name}`);
				if (xml === null) return null;
				for (const path of named(xml)) paths.add(path);
			}
		}
		const devices = new Set<string>();
		for (const path of paths) devices.add(await follow(path, deps));
		return [...devices];
	} catch {
		return null;
	}
}
