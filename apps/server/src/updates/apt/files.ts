import {
	closeSync,
	existsSync,
	fstatSync,
	openSync,
	readdirSync,
	readSync,
	statSync,
} from "node:fs";
import { release } from "node:os";
import { isNewerKernel } from "@neo/shared";

// What neo reads about apt without asking the helper: world-readable files. Each read is bounded and never throws.

/** The files behind `AptStatusView`, as a seam: tests and the mock host give their own. */
export interface AptFiles {
	/** `/run/reboot-required` and the packages in `/run/reboot-required.pkgs`. */
	rebootRequired(): { required: boolean; packages: string[] };
	/**
	 * What apt will really do about automatic upgrades (`APT::Periodic::Unattended-Upgrade`, the last definition in
	 * `/etc/apt/apt.conf.d`), and whether neo's file is the one that decides it.
	 */
	securityState(): SecurityState;
	/** `unattended-upgrades` is installed. */
	unattendedInstalled(): boolean;
	/** The end of `/var/log/unattended-upgrades/unattended-upgrades.log` (at most 64 KiB), or null. */
	unattendedLog(): string | null;
	/**
	 * When apt last rebuilt its package cache (`/var/cache/apt/pkgcache.bin`, which `apt-get update` regenerates), in ms,
	 * or null when it cannot be read. apt-daily refreshes the lists behind neo's back, so a list older than this is stale.
	 */
	listsChangedAt(): number | null;
	/** `/proc/sys/kernel/random/boot_id`: a new uuid at every boot. Auto-update tells a reboot from none by it. */
	bootId?(): string | null;
	/** `uname -r` of the running kernel (default: `os.release`; the mock host has its own). */
	kernelRelease?(): string;
	/** The kernel in `/boot` that the boot menu puts before the running one, or null; `"unreadable"` when `/boot` cannot be read. */
	newerKernel?(): NewerKernel | "unreadable" | null;
}

export interface NewerKernel {
	/** `uname -r`. */
	running: string;
	newest: string;
	/** When its image arrived in `/boot` (ms): the change time, which dpkg sets when it puts the file in place. */
	installedAt: number;
	/** Its initramfs is there (or the running kernel has none either): without one it would not start. */
	complete: boolean;
}

export interface BootFile {
	name: string;
	changedAt: number;
	size: number;
}

/** The newest kernel among the `/boot` entries, when its version is newer than the running one's. */
export function newerKernelOf(
	running: string,
	boot: BootFile[],
): NewerKernel | null {
	const size = (name: string) => boot.find((f) => f.name === name)?.size ?? 0;
	const usesInitrd = size(`initrd.img-${running}`) > 0;
	let best: NewerKernel | null = null;
	for (const file of boot) {
		const release = /^vmlinuz-([0-9a-z.+~-]{1,80})$/.exec(file.name)?.[1];
		if (release && isNewerKernel(release, best?.newest ?? running))
			best = {
				running,
				newest: release,
				installedAt: file.changedAt,
				complete:
					!usesInitrd || (file.size > 0 && size(`initrd.img-${release}`) > 0),
			};
	}
	return best;
}

export const BOOT_ID_FILE = "/proc/sys/kernel/random/boot_id";

export const REBOOT_FLAG = "/run/reboot-required";
export const REBOOT_PKGS = "/run/reboot-required.pkgs";
export const APT_CONF_DIR = "/etc/apt/apt.conf.d";
export const SECURITY_FILE_NAME = "52neo-security-updates";
export const PKGCACHE = "/var/cache/apt/pkgcache.bin";
const BOOT_DIR = "/boot";

export interface SecurityState {
	/** apt runs unattended upgrades every day (whoever configured that). */
	enabled: boolean;
	/** neo's file is the last definition, so the switch on the page is what decides. */
	byNeo: boolean;
}

// Files apt itself does not read (package-manager leftovers, editor backups).
const APT_IGNORED = /(~|\.(dpkg-[a-z]+|disabled|bak|save|orig|rej))$/;
const PERIODIC_FLAT = /\bAPT::Periodic::Unattended-Upgrade\s+"([^"]*)"\s*;/g;
const PERIODIC_NESTED = /\bAPT::Periodic\s*\{([^}]*)\}/g;
const PERIODIC_INNER = /\bUnattended-Upgrade\s+"([^"]*)"\s*;/g;

const stripComments = (text: string) =>
	text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");

const isOn = (value: string) => {
	const v = value.trim().toLowerCase();
	return (
		v === "true" || v === "yes" || v === "on" || Number.parseInt(v, 10) > 0
	);
};

/**
 * The effective `APT::Periodic::Unattended-Upgrade` from the files of `apt.conf.d`: files in name order, the last
 * definition wins (what `apt-config dump` shows for this one key). Only the two plain spellings are read.
 */
export function securityStateOf(
	files: { name: string; text: string }[],
): SecurityState {
	let state: SecurityState = { enabled: false, byNeo: false };
	for (const file of [...files].sort((a, b) =>
		a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
	)) {
		if (APT_IGNORED.test(file.name)) continue;
		const text = stripComments(file.text);
		const found: { at: number; value: string }[] = [];
		for (const m of text.matchAll(PERIODIC_FLAT))
			found.push({ at: m.index, value: m[1] ?? "" });
		for (const block of text.matchAll(PERIODIC_NESTED))
			for (const m of (block[1] ?? "").matchAll(PERIODIC_INNER))
				found.push({ at: block.index + m.index, value: m[1] ?? "" });
		found.sort((a, b) => a.at - b.at);
		const last = found.at(-1);
		if (last)
			state = {
				enabled: isOn(last.value),
				byNeo: file.name === SECURITY_FILE_NAME,
			};
	}
	return state;
}
export const UNATTENDED_BIN = "/usr/bin/unattended-upgrade";
export const UNATTENDED_LOG =
	"/var/log/unattended-upgrades/unattended-upgrades.log";

/** The end of a file as text (null when it cannot be read). Opens once and reads from that handle. */
function tailOfFile(path: string, max: number): string | null {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const size = fstatSync(fd).size;
		const length = Math.min(size, max);
		const buffer = Buffer.alloc(length);
		let read = 0;
		while (read < length) {
			const n = readSync(fd, buffer, read, length - read, size - length + read);
			if (n === 0) break;
			read += n;
		}
		return buffer.subarray(0, read).toString("utf8");
	} catch {
		return null;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

const NAME = /^[a-z0-9][a-z0-9+.-]{0,99}$/;

export const realAptFiles = (): AptFiles => ({
	rebootRequired() {
		if (!existsSync(REBOOT_FLAG)) return { required: false, packages: [] };
		const text = tailOfFile(REBOOT_PKGS, 16 * 1024) ?? "";
		const packages = [...new Set(text.split("\n").map((l) => l.trim()))]
			.filter((n) => NAME.test(n))
			.slice(0, 100);
		return { required: true, packages };
	},
	securityState() {
		try {
			const files = readdirSync(APT_CONF_DIR)
				.filter((n) => /^[A-Za-z0-9_.-]{1,100}$/.test(n))
				.map((name) => ({
					name,
					text: tailOfFile(`${APT_CONF_DIR}/${name}`, 64 * 1024) ?? "",
				}));
			return securityStateOf(files);
		} catch {
			return { enabled: false, byNeo: false };
		}
	},
	unattendedInstalled: () => existsSync(UNATTENDED_BIN),
	unattendedLog: () => tailOfFile(UNATTENDED_LOG, 64 * 1024),
	listsChangedAt() {
		try {
			return Math.floor(statSync(PKGCACHE).mtimeMs);
		} catch {
			return null;
		}
	},
	bootId() {
		const id = (tailOfFile(BOOT_ID_FILE, 128) ?? "").trim();
		return /^[0-9a-f-]{36}$/.test(id) ? id : null;
	},
	newerKernel: () => readBoot(BOOT_DIR, release()),
});

const codeOf = (error: unknown): string | undefined =>
	(error as NodeJS.ErrnoException).code;

/**
 * `newerKernelOf` for the files of `dir`. No such folder (a container) is "none"; a folder or file that may not be read is
 * `"unreadable"`, so that nothing reboots on a guess.
 */
export function readBoot(
	dir: string,
	running: string,
): NewerKernel | "unreadable" | null {
	try {
		const files: BootFile[] = [];
		for (const name of readdirSync(dir)) {
			if (!/^(vmlinuz|initrd\.img)-/.test(name)) continue;
			try {
				const info = statSync(`${dir}/${name}`);
				files.push({
					name,
					changedAt: Math.floor(info.ctimeMs),
					size: info.size,
				});
			} catch (error) {
				// removed while the folder was read, or a link to nothing
				if (codeOf(error) !== "ENOENT") throw error;
			}
		}
		return newerKernelOf(running, files);
	} catch (error) {
		return codeOf(error) === "ENOENT" ? null : "unreadable";
	}
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const CONTROL = /[\u0000-\u001f\u007f]/g;
const START =
	/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:,\d+)? INFO Starting unattended upgrades script/;

/** The last unattended run in the package's log: when it started and its first lines (at most 12, each at most 300 characters). */
export function lastUnattendedRun(
	text: string | null,
): { at: number | null; lines: string[] } | null {
	if (text === null) return null;
	const lines = text.split("\n");
	let start = -1;
	for (let i = lines.length - 1; i >= 0; i--)
		if (START.test(lines[i] ?? "")) {
			start = i;
			break;
		}
	if (start === -1) return null;
	const first = START.exec(lines[start] ?? "")?.[1];
	const parsed = first ? Date.parse(first.replace(" ", "T")) : Number.NaN;
	return {
		at: Number.isFinite(parsed) ? parsed : null,
		lines: lines
			.slice(start, start + 12)
			.map((l) => l.replace(CONTROL, " ").trimEnd().slice(0, 300))
			.filter((l) => l !== ""),
	};
}
