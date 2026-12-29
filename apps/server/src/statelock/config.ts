import { readFile } from "node:fs/promises";
import { NeoError } from "@neo/shared";
import { z } from "zod";

// The state lock (docs/superpowers/specs/2026-11-26-state-encryption-design.md): all mutable state lives in one LUKS2 volume
// that is opened after every boot. This file is the one place that names the fixed paths and reads the non-secret config
// that the conversion writes. Without the config file the feature is dormant and every caller behaves as before.

export const STATE_LOCK_CONFIG_PATH = "/etc/neo/state-lock.conf";
export const STATE_MAPPER = "neo-state";
export const STATE_MAPPER_DEVICE = `/dev/mapper/${STATE_MAPPER}`;
export const STATE_MOUNT_POINT = "/srv/neo-state";
/** Where the volume keeps the source of a bind: `<this>/<target without the leading slash>`. */
export const STATE_BINDS_DIR = `${STATE_MOUNT_POINT}/binds`;
export const UNLOCK_RUN_DIR = "/run/neo-unlock";
export const UNLOCK_SOCKET = `${UNLOCK_RUN_DIR}/open.sock`;
export const UNLOCK_ATTEMPTS_FILE = `${UNLOCK_RUN_DIR}/attempts`;
/** binds.sh writes here why it stopped (a lost source); the lock page and neo-unlock show it. */
export const UNLOCK_BINDS_FAILED_FILE = `${UNLOCK_RUN_DIR}/binds-failed`;
export const UNLOCK_TLS_DIR = "/etc/neo/unlock-tls";
/**
 * Written by install/tools/state-lock/readable-root.sh in phase 1 of the conversion (on the host that is not locked yet): neo then asks
 * Caddy for the panel name's own certificate and copies it to UNLOCK_TLS_DIR, so that the first locked boot has a lock page. Nothing else
 * of the state lock follows from it.
 */
export const UNLOCK_CERT_PREPARE_MARKER = "/etc/neo/unlock-cert.prepare";
/** The locked-mode DNS configurations (the panel name only): `lan.conf` and `ts.conf`, written by neo while unlocked. */
export const UNLOCK_DNS_DIR = "/etc/neo/unlock-dns";
export const UNLOCKED_TARGET = "neo-unlocked.target";
export const LOCKED_TARGET = "neo-locked.target";

const absolutePath = z
	.string()
	.regex(/^\/[^\0]*$/, "must be an absolute path")
	.refine(
		(p) => !p.split("/").includes(".."),
		"must not contain a .. component",
	);

export const StateLockBind = z.object({
	source: absolutePath,
	target: absolutePath,
	kind: z.enum(["dir", "file"]),
});
export type StateLockBind = z.infer<typeof StateLockBind>;

export const StateLockConfig = z.object({
	version: z.literal(1),
	partUuid: z
		.string()
		.regex(
			/^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/,
			"must be a partition UUID",
		),
	mapper: z.literal(STATE_MAPPER),
	mountPoint: z.literal(STATE_MOUNT_POINT),
	// There is no list of binds here: install/state-lock/binds.list is the one list (binds.sh, stage 58 and the tests read it). A `binds`
	// key in the file is ignored (review M13).
});
export type StateLockConfig = z.infer<typeof StateLockConfig>;

/**
 * The state lock config, or null when the file is absent (the feature is dormant). A file that exists but cannot be
 * parsed is an error, never "absent": a broken file must not make a locked host behave like an unlocked one.
 */
export async function readStateLockConfig(
	path: string = STATE_LOCK_CONFIG_PATH,
): Promise<StateLockConfig | null> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new NeoError(
			"INVALID",
			`state lock config ${path} cannot be read: ${(e as Error).message}`,
		);
	}
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new NeoError(
			"INVALID",
			`state lock config ${path} is not valid JSON`,
		);
	}
	const parsed = StateLockConfig.safeParse(json);
	if (!parsed.success) {
		throw new NeoError(
			"INVALID",
			`state lock config ${path} is invalid: ${parsed.error.issues
				.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`)
				.join("; ")}`,
		);
	}
	return parsed.data;
}

/** True when the state lock is configured on this host (the config file exists). Throws on a broken file. */
export async function isStateLocked(
	path: string = STATE_LOCK_CONFIG_PATH,
): Promise<boolean> {
	return (await readStateLockConfig(path)) !== null;
}

/** The source of a bind target inside the volume. */
export function bindSource(target: string): string {
	return `${STATE_BINDS_DIR}/${target.replace(/^\/+/, "")}`;
}

/** Parses install/state-lock/binds.list: `<kind> <target>` per line, `#` comments and blank lines ignored. */
export function parseBindList(text: string): StateLockBind[] {
	const out: StateLockBind[] = [];
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (line === "" || line.startsWith("#")) continue;
		const m = /^(dir|file)\s+(\/\S+)$/.exec(line);
		if (!m) throw new NeoError("INVALID", `binds.list: bad line "${line}"`);
		const parsed = StateLockBind.safeParse({
			kind: m[1],
			target: m[2],
			source: bindSource(m[2] as string),
		});
		if (!parsed.success)
			throw new NeoError("INVALID", `binds.list: bad path in "${line}"`);
		out.push(parsed.data);
	}
	return out;
}

export interface StateLockUnit {
	unit: string;
	/** No [Install] section: started by a socket, the helper or neo; gets the drop-in but is not pulled in by the target. */
	onDemand: boolean;
}

/** Parses install/state-lock/units.list: `<unit>` or `<unit> ondemand` per line. */
export function parseUnitList(text: string): StateLockUnit[] {
	const out: StateLockUnit[] = [];
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (line === "" || line.startsWith("#")) continue;
		const m =
			/^([A-Za-z0-9@:._\\-]+\.(?:service|socket|timer|mount|path|target))( ondemand)?$/.exec(
				line,
			);
		if (!m) throw new NeoError("INVALID", `units.list: bad line "${line}"`);
		out.push({ unit: m[1] as string, onDemand: m[2] !== undefined });
	}
	return out;
}

/**
 * Every path that neo (server, helper) or the installer writes outside the bind targets once the state lock is configured,
 * with the reason it cannot name a stack, VM, share or internal name. readable-root.test.ts fails when a helper operation
 * or a stage writes a path that is neither under a bind target nor listed here. Keep one entry per line; the test greps it.
 */
export const READABLE_ROOT_WRITES: readonly { path: string; reason: string }[] =
	[
		{ path: "/opt/neo", reason: "no names: release code, node, caddy binary" },
		{ path: "/run", reason: "no names: tmpfs, gone at power-off" },
		{
			path: "/etc/apparmor.d/local",
			reason:
				"no names: the fixed watchdog deny rule of libvirtd's profile (stage 65); AppArmor reads it at boot, before the unlock",
		},
		{
			path: "/etc/systemd/system",
			reason:
				"no names: neod's own fixed unit names and drop-ins; share mount units live in the volume",
		},
		{
			path: "/srv/disks",
			reason:
				"no names: the slot folders disk1 to disk8 the installer makes, empty and immutable; data disks are mounted over them and are not encrypted by the state lock",
		},
		{
			path: "/etc/neo",
			reason:
				"no names: state-lock.conf, unlock-tls, unlock-dns, neo.env is bound from the volume",
		},
		{
			path: "/etc/neo/unlock-dns",
			reason:
				"no names but the panel's own, which the unlock certificate already makes public: the locked-mode DNS answers neo.<zone> only (dns/render.ts, renderLockedDnsmasqConf)",
		},
		{
			path: "/etc/ssh",
			reason: "no names: login user's keys and sshd drop-in",
		},
		{
			path: "/usr/local/lib/neo",
			reason: "no names: installer-owned scripts and fixed env files",
		},
		{
			path: "/usr/local/sbin",
			reason: "no names: neo-net-confirm and the like",
		},
		{ path: "/usr/local/bin", reason: "no names: the neo and neo-unlock CLIs" },
		{ path: "/usr/share/neo", reason: "no names: tmux.conf, caddy bootstrap" },
		{
			path: "/etc/polkit-1/rules.d",
			reason: "no names: fixed neo-job-* unit pattern",
		},
		{
			path: "/etc/sysctl.d",
			reason: "no names: fixed kernel settings of network flows",
		},
		{
			path: "/etc/modules-load.d",
			reason: "no names: fixed kernel module list",
		},
		{
			path: "/etc/logrotate.d",
			reason: "no names: fixed neo-cloudflared logrotate rule",
		},
		{
			path: "/etc/docker",
			reason: "no names: daemon.json holds pools and log settings only",
		},
		{
			path: "/var/lib/neo-update",
			reason: "no names: release tarball and update status",
		},
		{
			path: "/var/lib/neo-apt",
			reason: "no names: apt check logs of the host (package names only)",
		},
		{
			path: "/var/lib/neo-hwcheck",
			reason:
				"no names: the request (a run id and fixed words), the status and the report of the hardware check (drive models and figures) and its test files (a pattern of bytes, removed at the end)",
		},
		{
			path: "/var/lib/neo-net",
			reason: "no names: bridge configuration backups (NIC names)",
		},
		{
			path: "/var/lib/neonotesnas",
			reason: "no names: the empty mount point of the Notes bind",
		},
		{
			path: "/var/lib/neomemorynas",
			reason: "no names: the empty mount point of the Memory bind",
		},
		{
			path: "/var/lib/tailscale",
			reason: "no names: Tailscale's own state, readable root by design",
		},
		{
			path: "/etc/fstab",
			reason:
				"no names: the installer comments out the root's swapfile line, nothing else",
		},
		{
			path: "/var/cache/neo-install",
			reason:
				"no names: downloads of the installer (tailscale, docker, trivy, libvirt packages)",
		},
		{
			path: "/usr/share/keyrings",
			reason: "no names: apt signing keys of the installer",
		},
		{
			path: "/etc/apt/keyrings",
			reason: "no names: apt signing keys of the installer",
		},
		{
			path: "/etc/tmpfiles.d",
			reason:
				"no names: one fixed file, neo-drop.conf, which makes /run/neo-drop (tmpfs) at every boot",
		},
		{
			path: "/drop",
			reason:
				"no names: the four empty mount points of the Drop file process (/drop/root, /drop/staging, /drop/id, /drop/sock); the unit binds the Drop folders (in /var/lib/neo or on a share) onto them in its own namespace, so what is written through them lands at the bind source and never on the root",
		},
		{
			path: "/etc/apt/apt.conf.d",
			reason:
				"no names: two fixed files, the hook that re-wires the units after an upgrade (53neo-state-lock) and the security-update switch (52neo-security-updates)",
		},
	];

/** The mount points of a /proc/self/mountinfo (the fifth field of every line, with its octal escapes `\040` undone). */
export function mountPointsOf(mountinfo: string): Set<string> {
	const out = new Set<string>();
	for (const line of mountinfo.split("\n")) {
		const field = line.split(" ")[4];
		if (field === undefined) continue;
		out.add(
			field.replace(/\\([0-7]{3})/g, (_m, o: string) =>
				String.fromCharCode(Number.parseInt(o, 8)),
			),
		);
	}
	return out;
}

/**
 * The file system type of every mount point of a /proc/self/mountinfo (the word after the ` - ` separator). A mount point that a later
 * line mounts over wins, like in the kernel's view.
 */
export function mountFsTypes(mountinfo: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const line of mountinfo.split("\n")) {
		const [head, tail] = line.split(" - ", 2);
		const point = head?.split(" ")[4];
		const fstype = tail?.split(" ")[0];
		if (point === undefined || !fstype) continue;
		out.set(
			point.replace(/\\([0-7]{3})/g, (_m, o: string) =>
				String.fromCharCode(Number.parseInt(o, 8)),
			),
			fstype,
		);
	}
	return out;
}

/** Whether the volume is mounted on /srv/neo-state and every target of the bind list is a mount point (the lock page's view). */
export function bindsAreUp(mountinfo: string, bindList: string): boolean {
	const mounted = mountPointsOf(mountinfo);
	return (
		mounted.has(STATE_MOUNT_POINT) &&
		parseBindList(bindList).every((b) => mounted.has(b.target))
	);
}

/**
 * Like isStateLocked, but a config that cannot be read or parsed counts as configured (`onError` hears why). neo's start must not
 * depend on it: a throw here ended the process, systemd started it again, and the panel stayed down for as long as the file was
 * broken (review M6). A host with a broken config is still a host with the state lock.
 */
export async function isStateLockedOrBroken(
	path: string = STATE_LOCK_CONFIG_PATH,
	onError: (e: Error) => void = () => {},
): Promise<boolean> {
	try {
		return await isStateLocked(path);
	} catch (e) {
		onError(e as Error);
		return true;
	}
}

/**
 * The note binds.sh leaves when a source of the volume is gone: `missing source: /path /path`, fixed paths of binds.list. Anything
 * else (it comes from a file) is not shown.
 */
export function parseStartFailure(text: string): string | null {
	const line = text.replace(/\n$/, "");
	return /^missing source:( \/[A-Za-z0-9_./-]{1,100}){1,20}$/.test(line)
		? line
		: null;
}

/** binds.sh mount writes here `checking <epoch seconds>` while e2fsck runs (review m9). */
export const UNLOCK_CHECKING_FILE = `${UNLOCK_RUN_DIR}/checking`;

/**
 * Whether the note of a running file system check is there and fresh: exactly `checking <epoch seconds>`, and not older than a day
 * (a check that was killed leaves the note, and the page must not say "starting" for ever then). The file is root's, but only the
 * exact shape is believed.
 */
export function parseCheckingNote(text: string, nowMs: number): boolean {
	const m = /^checking ([0-9]{1,12})\n?$/.exec(text);
	if (!m) return false;
	const age = nowMs / 1000 - Number(m[1]);
	return age < 86_400;
}
