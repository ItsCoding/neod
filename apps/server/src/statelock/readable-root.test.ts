import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MOUNT_ROOT } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { FIXED } from "../helper/limits.js";
import { bindSource, parseBindList, READABLE_ROOT_WRITES } from "./config.js";

// The guard behind the state lock's promise (docs/superpowers/specs/2026-11-26-state-encryption-design.md, 2): nothing that names a
// user's data is written to the readable root. A new path in the helper or the installer must be a bind of the volume, or be
// listed in READABLE_ROOT_WRITES with its reason, or be marked here as read-only or a tool. A test that fails here is a question
// to answer, not a line to silence: "does this path ever hold a name of a share, stack, VM, image, file or user?".

const INSTALL = fileURLToPath(new URL("../../../../install/", import.meta.url));

const binds = parseBindList(
	await readFile(join(INSTALL, "state-lock", "binds.list"), "utf8"),
);
/** The folders that a unit of install/units mounts a tmpfs on. */
const tmpfsMounts = (await readdir(join(INSTALL, "units")))
	.filter((f) => f.endsWith(".mount"))
	.map((f) => readFileSync(join(INSTALL, "units", f), "utf8"))
	.filter((text) => /^Type=tmpfs$/m.test(text))
	.flatMap((text) => /^Where=(\/\S+)$/m.exec(text)?.[1] ?? []);
const under = (path: string, base: string) =>
	path === base || path.startsWith(`${base}/`);
const inBind = (path: string) => binds.some((b) => under(path, b.target));
const inReadableRoot = (path: string) =>
	READABLE_ROOT_WRITES.some((w) => under(path, w.path));
const covered = (path: string) => inBind(path) || inReadableRoot(path);

type Kind = "bind" | "readable-root" | "read-only" | "tool";
/**
 * Every key of the helper's FIXED table: what happens at that path. `bind`: the path is under a bind target (the volume).
 * `readable-root`: written on the root, no names (listed in READABLE_ROOT_WRITES). `read-only`: the helper only reads it.
 * `tool`: a binary. A new key must be classified here.
 */
const FIXED_KINDS: Record<keyof typeof FIXED, Kind> = {
	logRoot: "read-only", // libvirt's logs; /var/log is a bind, the helper only reads
	imageRoot: "read-only", // under /var/lib/libvirt (a bind), read for headers
	prlimit: "tool",
	qemuImg: "tool",
	stat: "tool",
	systemctl: "tool",
	systemdRun: "tool",
	timedatectl: "tool", // host.*: timedated writes /etc/localtime and the time service's switch, no names
	// host.name.set: our script writes the host's own name into /etc/hostname and /etc/hosts, which stay on the plain root (the
	// host answers to that name before the volume opens), and into neo.env and a note beside it
	setName: "tool",
	tailscale: "tool", // tailscale.routes.set: `set --advertise-routes=<list>`, writes nothing of its own to the root
	unitDir: "readable-root", // fixed unit names only; share units go to runUnitDir/stateUnitDir with the lock
	mountRoot: "bind",
	version: "read-only",
	nvramDir: "bind",
	swtpmDir: "bind",
	keptFirmwareDir: "bind", // under /var/lib/libvirt: UEFI and TPM files that were replaced (TPM keys)
	qemuRunDir: "read-only",
	swtpmRunDir: "read-only",
	aptDir: "readable-root",
	autoUpdateDir: "readable-root",
	tar: "tool",
	dpkgQuery: "tool",
	qemuConf: "bind", // /etc/libvirt
	passwd: "read-only",
	procRoot: "read-only",
	group: "read-only",
	powercapDir: "read-only",
	powercapDevicesDir: "read-only",
	neoEnv: "read-only", // box.release reads the role of the host
	journalctl: "tool",
	agentKeys: "read-only", // journal.read on a box: the address of the panel
	boxSshDir: "readable-root", // box.release deletes the two key files of a box; fixed names, no content (under /etc/neo)
	stateLockConf: "readable-root",
	runUnitDir: "readable-root", // tmpfs
	stateUnitDir: "bind", // the volume itself (/srv/neo-state), not a bind target: checked below
	caddyStorage: "bind",
	unlockTlsDir: "readable-root",
	sshd: "tool", // statelock.lockout.check: sshd -T prints the settings and starts nothing
	stateUnitsList: "read-only", // statelock.lockout.check reads the list of units behind the unlock
	sshAuthDir: "read-only", // the root copy of the login user's keys, only read
	mountinfo: "read-only", // disk.scan reads the helper's own mount table
	nice: "tool",
	ionice: "tool",
	hwcheckDir: "readable-root", // the request of the hardware check (fixed words, a run id), its status and report: no names
};

describe("the recovery key folder (review 5, concern 1)", () => {
	// /srv/neo-state/recovery holds the recovery key and neo's recovery code in plain text, inside the volume, 0700 root. Nothing may hand
	// that folder to anyone below root: no bind target puts it somewhere neo or the login user can reach, and it is no share, stack or
	// Files root.
	test("no bind of the lock exposes the volume's recovery folder, and the volume is not under the share root", () => {
		for (const b of binds) {
			expect(under(b.target, "/srv/neo-state"), b.target).toBe(false);
			expect(
				under(bindSource(b.target), "/srv/neo-state/recovery"),
				b.target,
			).toBe(false);
		}
		expect(under("/srv/neo-state/recovery", MOUNT_ROOT)).toBe(false);
		expect(under("/srv/neo-state/recovery", "/srv/stacks")).toBe(false);
	});
});

describe("the helper's FIXED paths", () => {
	test("every key is classified, and no classification is left without a key", () => {
		expect(Object.keys(FIXED).sort()).toEqual(Object.keys(FIXED_KINDS).sort());
	});

	test("what the helper writes is on the volume, on tmpfs, or listed with its reason", () => {
		const volume = (path: string) => under(path, "/srv/neo-state");
		for (const [key, kind] of Object.entries(FIXED_KINDS) as [
			keyof typeof FIXED,
			Kind,
		][]) {
			const path = FIXED[key];
			if (kind === "bind")
				expect(inBind(path) || volume(path), `${key} ${path}`).toBe(true);
			if (kind === "readable-root")
				expect(inReadableRoot(path), `${key} ${path}`).toBe(true);
		}
	});
});

describe("the installer's paths", () => {
	/** `NAME=value` lines of lib.sh with $NAME and ${NAME} filled in. */
	async function libPaths(): Promise<Map<string, string>> {
		const text = await readFile(join(INSTALL, "lib.sh"), "utf8");
		const vars = new Map<string, string>();
		const expand = (value: string): string =>
			value.replace(/\$\{?([A-Z_][A-Z0-9_]*)\}?/g, (_m, n: string) => {
				const v = vars.get(n);
				return v === undefined ? `$${n}` : v;
			});
		for (const line of text.split("\n")) {
			const m = /^(NEO_[A-Z0-9_]+)=(\S+)$/.exec(line);
			if (!m) continue;
			vars.set(m[1] as string, expand((m[2] as string).replace(/^"|"$/g, "")));
		}
		return vars;
	}

	// Constants of lib.sh that are absolute paths but never hold a name, or are read only, or are not on this host's root.
	const LIB_NOT_WRITTEN = new Set([
		"NEO_PROC_SYS", // /proc/sys: kernel settings, a pseudo file system
		"NEO_STATE_MOUNT", // the volume's own mount point (an empty folder on the root)
		"NEO_CADDY_KEPT_DIR", // /usr/local/lib/neo-caddy: a kept copy of the caddy binary
		"NEO_CLOUDFLARED_KEPT_DIR", // /var/lib/neo-cloudflared: a kept copy of the cloudflared binary
		"NEO_POOL_ISO_DIR", // under /var/lib/libvirt (a bind)
		"NEO_POOL_VMS_DIR", // under /var/lib/libvirt (a bind)
		"NEO_RESOLVED_DROPIN", // E3b review 14, m7: LLMNR off; written by the installer and the conversion (wire-root.sh), a fixed text without names, never by a running neo
		"NEO_NM_DROPIN", // the same for NetworkManager's connectivity setting
		"NEO_POWER_LOGIND_DROPIN", // stage 61: logind ignores the power key; a fixed text without names, written by the installer only
	]);

	test("every absolute path that lib.sh names is on the volume or listed as a write with no names", async () => {
		const paths = await libPaths();
		const missing: string[] = [];
		for (const [name, value] of paths) {
			if (!value.startsWith("/") || value.includes("$")) continue;
			if (LIB_NOT_WRITTEN.has(name)) continue;
			if (!covered(value)) missing.push(`${name}=${value}`);
		}
		expect(missing).toEqual([]);
	});

	test("every literal absolute path that a stage creates with install -d or -m is covered", async () => {
		const stages = (await readdir(join(INSTALL, "stages"))).filter((f) =>
			f.endsWith(".sh"),
		);
		const missing: string[] = [];
		for (const file of stages) {
			const text = await readFile(join(INSTALL, "stages", file), "utf8");
			for (const line of text.split("\n")) {
				if (!/\binstall\s+(-[a-zA-Z]+\s+)*-[dm]\b/.test(line)) continue;
				for (const m of line.matchAll(/(?:^|\s|")(\/[A-Za-z0-9_./-]+)/g)) {
					const path = (m[1] as string).replace(/\/$/, "");
					if (!/^\/(etc|var|srv|opt|usr|home|root|mnt|run)\//.test(path))
						continue;
					if (!covered(path) && !under(path, "/srv/neo-state"))
						missing.push(`${file}: ${path}`);
				}
			}
		}
		expect(missing).toEqual([]);
	});

	test("the paths the lock itself adds are covered (ssh keys, unit folders, the volume's unit copy)", () => {
		for (const path of [
			"/etc/ssh/authorized_keys/neo",
			"/etc/ssh/sshd_config.d/50-neo-state.conf",
			"/etc/neo/unlock-tls/cert.pem",
			"/etc/neo/state-lock.conf",
			"/run/systemd/system/mnt-neo-x.mount",
			"/usr/local/lib/neo/state-lock/binds.sh",
			"/usr/local/sbin/neo-unlock",
		])
			expect(covered(path), path).toBe(true);
		// and names live on the volume
		for (const path of [
			"/mnt/neo/share",
			"/srv/stacks/app",
			"/var/lib/docker/volumes",
			"/etc/libvirt/qemu/vm.xml",
			"/var/log/journal",
		])
			expect(inBind(path), path).toBe(true);
	});
});

describe("the paths that unit files and drop-ins let a service write (review M12)", () => {
	/** Every value of the given keys in a unit file, with the directory the *Directory= keys are relative to. */
	function writablePaths(text: string): { key: string; path: string }[] {
		const out: { key: string; path: string }[] = [];
		const base: Record<string, string> = {
			StateDirectory: "/var/lib",
			LogsDirectory: "/var/log",
			CacheDirectory: "/var/cache",
			ConfigurationDirectory: "/etc",
		};
		for (const raw of text.split("\n")) {
			const line = raw.trim();
			const eq = line.indexOf("=");
			if (eq < 1 || line.startsWith("#")) continue;
			const key = line.slice(0, eq);
			const value = line.slice(eq + 1).trim();
			if (key === "ReadWritePaths" || key === "BindPaths") {
				for (const p of value.split(/\s+/))
					if (p !== "")
						out.push({
							key,
							path: p.replace(/^[-+!]+/, "").split(":")[0] as string,
						});
			} else if (key in base) {
				for (const p of value.split(/\s+/))
					if (p !== "") out.push({ key, path: `${base[key]}/${p}` });
			} else if (key === "WorkingDirectory") {
				// `/` is a working directory that nothing is written to
				if (value !== "" && value !== "~" && value !== "/")
					out.push({ key, path: value.replace(/^-/, "") });
			} else if (key === "Environment") {
				for (const m of value.matchAll(/XDG_[A-Z_]+=("?)(\/[^\s"]+)\1/g))
					out.push({ key: "Environment", path: m[2] as string });
			}
		}
		return out;
	}

	// tmpfs and the volume itself are not the readable root; neither is a folder that install/units mounts a tmpfs on
	// (media-neo.mount: the folders of removable drives are made on it, so their label names never reach the root disk)
	const outside = (path: string) =>
		under(path, "/run") ||
		under(path, "/tmp") ||
		under(path, "/srv/neo-state") ||
		tmpfsMounts.some((where) => under(path, where));

	test("/media/neo is a tmpfs mount, not a write on the readable root", () => {
		expect(tmpfsMounts).toContain("/media/neo");
		expect(READABLE_ROOT_WRITES.map((w) => w.path)).not.toContain("/media/neo");
		expect(inReadableRoot("/media/neo/USB")).toBe(false);
	});

	test("every folder a unit or a drop-in makes writable is on the volume, on tmpfs, or listed with its reason", async () => {
		const files: [string, string][] = [];
		for (const f of await readdir(join(INSTALL, "units")))
			files.push([
				`units/${f}`,
				await readFile(join(INSTALL, "units", f), "utf8"),
			]);
		for (const f of (await readdir(join(INSTALL, "state-lock"))).filter((n) =>
			n.endsWith(".conf"),
		))
			files.push([
				`state-lock/${f}`,
				await readFile(join(INSTALL, "state-lock", f), "utf8"),
			]);
		const missing: string[] = [];
		let seen = 0;
		for (const [file, text] of files)
			for (const { key, path } of writablePaths(text)) {
				seen++;
				if (!covered(path) && !outside(path))
					missing.push(`${file}: ${key}=${path}`);
			}
		expect(seen).toBeGreaterThan(10);
		expect(missing).toEqual([]);
	});

	test("the reader sees what it should: ReadWritePaths, StateDirectory, XDG variables", () => {
		expect(
			writablePaths(
				"ReadWritePaths=-/var/lib/neo /run/x\nStateDirectory=neo foo\nEnvironment=XDG_CONFIG_HOME=/var/lib/neo/.config A=b\nWorkingDirectory=/srv/stacks\nCacheDirectory=bar",
			),
		).toEqual([
			{ key: "ReadWritePaths", path: "/var/lib/neo" },
			{ key: "ReadWritePaths", path: "/run/x" },
			{ key: "StateDirectory", path: "/var/lib/neo" },
			{ key: "StateDirectory", path: "/var/lib/foo" },
			{ key: "Environment", path: "/var/lib/neo/.config" },
			{ key: "WorkingDirectory", path: "/srv/stacks" },
			{ key: "CacheDirectory", path: "/var/cache/bar" },
		]);
	});

	test("it would catch a new one: a unit that writes /var/lib/newthing", () => {
		const found = writablePaths("[Service]\nStateDirectory=newthing\n");
		expect(found.every(({ path }) => covered(path) || outside(path))).toBe(
			false,
		);
	});
});
