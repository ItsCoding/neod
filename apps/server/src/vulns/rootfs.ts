import { randomBytes } from "node:crypto";
import {
	mkdir,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";

// The folder `trivy rootfs` scans for the host and for Debian VMs (spec 6.1, with the owner's decision of 2026-11-22 on top).
// It is built by neo from two inputs it already holds, the machine's os-release and its dpkg status file, and it holds
// exactly three files:
//
//   etc/os-release          regenerated: ID and VERSION_ID only
//   etc/debian_version      derived from VERSION_ID (Trivy's Debian detection reads this file, not os-release: with only
//                           the other two it detects no operating system and reports nothing at all)
//   var/lib/dpkg/status     the package list, verbatim
//
// It lives under a 0700 directory, is removed in `finally`, and a leftover of a crash is swept on the next start.

/** A target neo cannot scan; the text is shown as "Not covered: <reason>". */
export class NotCoveredError extends Error {
	constructor(reason: string) {
		super(reason);
		this.name = "NotCoveredError";
	}
}

/** The largest dpkg status file the scan reads. */
export const MAX_DPKG_STATUS_BYTES = 16 * 1024 * 1024;
const MAX_OS_RELEASE_BYTES = 16 * 1024;
const VERSION_ID = /^[0-9]{1,3}(\.[0-9]{1,3}){0,2}$/;
const SCAN_DIR = /^scan-[0-9a-f]{16}$/;

export interface RootfsInput {
	osRelease: Record<string, string>;
	dpkgStatus: Buffer;
}

/**
 * The Debian version to give Trivy, from os-release. Debian only: another distribution, and a Debian without a version
 * number (testing, unstable), are not covered. VERSION_ID is checked strictly because it becomes the content of a file.
 */
export function debianVersion(osRelease: Record<string, string>): string {
	const id = osRelease.ID?.trim().toLowerCase();
	if (id !== "debian")
		throw new NotCoveredError(
			id
				? `${id} is not Debian; only Debian is scanned`
				: "its operating system is not named",
		);
	const version = osRelease.VERSION_ID?.trim();
	if (!version) throw new NotCoveredError("this Debian has no version number");
	if (!VERSION_ID.test(version))
		throw new NotCoveredError("its Debian version is not a number");
	return version;
}

/** The number of packages in a dpkg status file; throws NotCoveredError when it is not one. */
export function checkDpkgStatus(status: Buffer): number {
	if (status.length === 0)
		throw new NotCoveredError("its package list is empty");
	if (status.length > MAX_DPKG_STATUS_BYTES)
		throw new NotCoveredError("its package list is too large");
	if (status.includes(0))
		throw new NotCoveredError("its package list is not text");
	const text = status.toString("utf8");
	const count = text.match(/^Package: /gm)?.length ?? 0;
	if (count === 0)
		throw new NotCoveredError("its package list names no package");
	return count;
}

export interface Rootfs {
	dir: string;
	packages: number;
}

/**
 * Builds the folder under `baseDir` (created 0700 when it is missing), runs `fn` and removes the folder whatever happens.
 */
export async function withRootfs<T>(
	input: RootfsInput,
	baseDir: string,
	fn: (rootfs: Rootfs) => Promise<T>,
): Promise<T> {
	// all checks first, so nothing is written for a target that is refused
	const version = debianVersion(input.osRelease);
	const packages = checkDpkgStatus(input.dpkgStatus);
	await mkdir(baseDir, { recursive: true, mode: 0o700 });
	const dir = join(baseDir, `scan-${randomBytes(8).toString("hex")}`);
	try {
		await mkdir(dir, { mode: 0o700 });
		await mkdir(join(dir, "etc"), { mode: 0o700 });
		await mkdir(join(dir, "var", "lib", "dpkg"), {
			recursive: true,
			mode: 0o700,
		});
		const put = (rel: string, data: string | Buffer) =>
			writeFile(join(dir, rel), data, { mode: 0o600, flag: "wx" });
		await put("etc/os-release", `ID=debian\nVERSION_ID="${version}"\n`);
		await put("etc/debian_version", `${version}\n`);
		await put("var/lib/dpkg/status", input.dpkgStatus);
		return await fn({ dir, packages });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const OS_LINE = /^([A-Z][A-Z0-9_]{0,63})=(.*)$/;

/** Reads the host's own os-release and dpkg status (under `root`, `/` on a real host). */
export async function readHostRootfsInput(root = "/"): Promise<RootfsInput> {
	const read = async (rel: string, cap: number, what: string) => {
		const path = join(root, rel);
		let size: number;
		try {
			size = (await stat(path)).size;
		} catch {
			throw new NotCoveredError(`this host has no ${what}`);
		}
		if (size > cap) throw new NotCoveredError(`${what} is too large`);
		return readFile(path);
	};
	const osText = (
		await read("etc/os-release", MAX_OS_RELEASE_BYTES, "os-release")
	).toString("utf8");
	const osRelease: Record<string, string> = {};
	for (const line of osText.split("\n")) {
		const m = OS_LINE.exec(line.trim());
		if (!m?.[1] || m[2] === undefined) continue;
		let value = m[2].trim();
		const q = value[0];
		if ((q === '"' || q === "'") && value.endsWith(q) && value.length >= 2)
			value = value.slice(1, -1);
		osRelease[m[1]] = value;
	}
	const dpkgStatus = await read(
		"var/lib/dpkg/status",
		MAX_DPKG_STATUS_BYTES,
		"dpkg status file",
	);
	return { osRelease, dpkgStatus };
}

/** Removes `scan-*` folders a crashed run left behind (older than `maxAgeMs`). Never throws. */
export async function sweepStaleRootfs(
	baseDir: string,
	now: number,
	maxAgeMs = 60 * 60 * 1000,
): Promise<number> {
	let names: string[];
	try {
		names = await readdir(baseDir);
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of names) {
		if (!SCAN_DIR.test(name)) continue;
		try {
			const info = await stat(join(baseDir, name));
			if (now - info.mtimeMs < maxAgeMs) continue;
			await rm(join(baseDir, name), { recursive: true, force: true });
			removed++;
		} catch {
			// gone already, or not ours to remove
		}
	}
	return removed;
}
