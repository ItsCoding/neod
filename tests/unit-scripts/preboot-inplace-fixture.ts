import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TEST_BASH } from "./test-bash.js";

// A fake single-SSD host for the in-place tools (install/preboot/inplace-*.sh): a root folder (NEO_CONV_ROOT), command stand-ins
// (tests/unit-scripts/bin/preboot-inplace/stub) whose answers the test sets, and helpers that read what the tools wrote. Nothing here touches the real
// system: the "disk" is a set of answers of lsblk, blkid, tune2fs ... and files under the fake /sys.

const REPO = process.cwd();
export const CLI = join(REPO, "install/preboot/neo-preboot");
export const BOOT_SH = join(REPO, "install/preboot/inplace-boot.sh");
export const REENCRYPT_SH = join(REPO, "install/preboot/reencrypt-run.sh");
const STUB = join(REPO, "tests/unit-scripts/bin/preboot-inplace/stub");

export const ROOT_DEV = "/dev/sda2";
export const ESP_DEV = "/dev/sda1";
export const DISK = "/dev/sda";
export const ROOT_PARTUUID = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0";
export const ESP_PARTUUID = "11111111-2222-4333-8444-555555555555";
export const FS_UUID = "6f365f67-492f-4372-8fd6-56f21eb942a6";
export const BOOT_PARTUUID = "99999999-8888-4777-8666-555555555555";
export const SECTORS_PER_MIB = 2048;
/** the root partition of the healthy host: 100 GiB, starting after a 1 GiB ESP */
export const ROOT_START = 2099200;
export const ROOT_SECTORS = 100 * 1024 * SECTORS_PER_MIB;
export const BLOCK_SIZE = 4096;

const COMMANDS = [
	"uname",
	"id",
	"hostname",
	"findmnt",
	"lsblk",
	"blkid",
	"tune2fs",
	"resize2fs",
	"e2fsck",
	"df",
	"swapon",
	"sfdisk",
	"partx",
	"mkfs.ext4",
	"wipefs",
	"cryptsetup",
	"mount",
	"mountpoint",
	"dpkg-query",
	"install",
	"apt-get",
	"grub-editenv",
	"umount",
	"update-initramfs",
	"update-grub",
	"grub-install",
	"grub-set-default",
	"lsinitramfs",
	"systemctl",
	"blockdev",
	"udevadm",
	"shred",
	"sleep",
	"flock",
	"neo-preboot",
];

/** the file name the stub looks for: the arguments with every character outside A-Za-z0-9.=,- turned into `_` */
/**
 * What a run of a script came to. A spawn that FAILED (no such command, EAGAIN or ETIMEDOUT on a loaded machine) has `status: null` and an `error`:
 * it throws with that error, so that a test never shows only "expected null to be 0" (a script killed by a signal also has a null status, but no error).
 */
export function spawned(r: SpawnSyncReturns<string>) {
	if (r.error)
		throw new Error(
			`the process could not be run or finished: ${r.error.message}`,
			{
				cause: r.error,
			},
		);
	return {
		status: r.status,
		signal: r.signal,
		stdout: r.stdout,
		stderr: r.stderr,
	};
}

export const stubKey = (args: string): string =>
	args.replace(/[^A-Za-z0-9.=,-]/g, "_").slice(0, 160);

export function neoDb(
	path: string,
	opts: { stackBackupAt?: number | null; vmBackupAt?: number | null } = {},
): void {
	const hour = 3_600_000;
	const stackAt =
		opts.stackBackupAt === undefined
			? Date.now() - 2 * hour
			: opts.stackBackupAt;
	const vmAt =
		opts.vmBackupAt === undefined ? Date.now() - 2 * hour : opts.vmBackupAt;
	rmSync(path, { force: true });
	const sql = [
		"create table stack(id text primary key, name text, box text not null default 'local');",
		"insert into stack(id, name) values('s1','web');",
		"create table backup_stack(stack_id text primary key, config text not null, updated_at integer not null);",
		"create table docker_backup_run(id text, stack_id text, kind text, result text, at integer);",
		"create table vm_backup(id text, machine_uuid text, state text, finished_at integer);",
		stackAt === null
			? ""
			: `insert into docker_backup_run values('r1','s1','backup','succeeded',${stackAt});`,
		vmAt === null
			? ""
			: `insert into vm_backup values('b1','11111111-2222-3333-4444-555555555555','succeeded',${vmAt});`,
	].join("\n");
	const r = spawnSync("sqlite3", [path, sql], { encoding: "utf8" });
	if (r.status !== 0) throw new Error(`sqlite3 failed: ${r.stderr}`);
}

export interface InplaceHostOptions {
	/** /boot is a partition of its own already (no split needed) */
	bootSeparate?: boolean;
	/** bytes in use on / */
	usedBytes?: number;
}

export class InplaceHost {
	readonly dir = mkdtempSync(join(tmpdir(), "neo-pb-inplace-"));
	readonly root = join(this.dir, "root");
	readonly state = join(this.dir, "state");
	readonly bin = join(this.dir, "bin");

	constructor(opts: InplaceHostOptions = {}) {
		for (const d of [this.root, join(this.state, "fx"), this.bin])
			mkdirSync(d, { recursive: true });
		for (const c of COMMANDS) symlinkSync(STUB, join(this.bin, c));
		writeFileSync(join(this.state, "calls"), "");
		this.populate(opts);
	}

	path(p: string): string {
		return join(this.root, p);
	}
	put(p: string, text: string, mode = 0o644): void {
		const f = this.path(p);
		mkdirSync(dirname(f), { recursive: true });
		writeFileSync(f, text);
		chmodSync(f, mode);
	}
	read(p: string): string {
		return readFileSync(this.path(p), "utf8");
	}
	exists(p: string): boolean {
		return existsSync(this.path(p));
	}
	remove(p: string): void {
		rmSync(this.path(p), { recursive: true, force: true });
	}
	/** what the stand-in command prints for these arguments */
	out(cmd: string, args: string, text: string): void {
		const f = join(this.state, "fx/out", cmd, stubKey(args));
		mkdirSync(dirname(f), { recursive: true });
		writeFileSync(f, text);
	}
	/** the exit code (or the codes of successive calls, one per line) of the stand-in */
	rc(cmd: string, args: string, ...codes: number[]): void {
		const f = join(this.state, "fx/rc", cmd, stubKey(args));
		mkdirSync(dirname(f), { recursive: true });
		writeFileSync(f, `${codes.join("\n")}\n`);
	}
	/** shell code run after the stand-in succeeded: the effect on the fake disk */
	effect(cmd: string, code: string): void {
		const f = join(this.state, "fx/effect", cmd);
		mkdirSync(dirname(f), { recursive: true });
		writeFileSync(f, `${code}\n`);
	}
	/** a power cut just before (or after) the n-th call of a command (n omitted: any call) */
	cut(when: "before" | "after", cmd: string, n?: number): void {
		writeFileSync(
			join(this.state, "fx", `kill-${when}-${cmd}${n ? `-${n}` : ""}`),
			"",
		);
	}
	clearCuts(): void {
		for (const f of readdirSync(join(this.state, "fx")))
			if (f.startsWith("kill-")) rmSync(join(this.state, "fx", f));
	}
	calls(): string[] {
		return readFileSync(join(this.state, "calls"), "utf8")
			.split("\n")
			.map((l) => l.trimEnd())
			.filter(Boolean);
	}
	/** the calls of one command, as `args` strings */
	callsOf(cmd: string): string[] {
		return this.calls()
			.filter((l) => l === cmd || l.startsWith(`${cmd} `))
			.map((l) => l.slice(cmd.length + 1));
	}
	/** what the n-th call of a command read on stdin (1-based) */
	stdin(cmd: string, n = 1): string {
		const f = join(this.state, "stdin", `${cmd}.${n}`);
		return existsSync(f) ? readFileSync(f, "utf8") : "";
	}
	resetCalls(): void {
		writeFileSync(join(this.state, "calls"), "");
		rmSync(join(this.state, "count"), { recursive: true, force: true });
		rmSync(join(this.state, "stdin"), { recursive: true, force: true });
	}
	/** a hash of every file name, mode and content below the root: "nothing was written" is a comparison of two of these */
	fingerprint(): string {
		const r = spawnSync(
			"sh",
			[
				"-c",
				'cd "$1" && find . -type f -o -type l | LC_ALL=C sort | while read -r f; do printf "%s " "$f"; cksum <"$f"; done',
				"sh",
				this.root,
			],
			{ encoding: "utf8" },
		);
		return r.stdout;
	}

	/** the journal on the ESP, as a flat object */
	journal(): Record<string, string> | null {
		const f = this.path("boot/efi/EFI/neod/inplace.json");
		if (!existsSync(f)) return null;
		const text = readFileSync(f, "utf8").trim();
		const o: Record<string, string> = {};
		for (const m of text.replace(/^\{|\}$/g, "").matchAll(/"(\w+)":([^,}]*)/g))
			o[m[1] as string] = (m[2] as string).replace(/^"|"$/g, "");
		return o;
	}
	putJournal(o: Record<string, string | number | boolean>): void {
		const body = Object.entries(o)
			.map(([k, v]) => `"${k}":${typeof v === "string" ? `"${v}"` : v}`)
			.join(",");
		this.put("boot/efi/EFI/neod/inplace.json", `{${body}}\n`);
	}

	run(
		args: string[],
		opts: { input?: string; env?: Record<string, string> } = {},
	) {
		const r = spawnSync(TEST_BASH, [CLI, ...args], {
			env: {
				PATH: `${this.bin}:/usr/bin:/bin`,
				NEO_CONV_TESTING: "1",
				NEO_CONV_ROOT: this.root,
				NEO_CONV_NOW: String(Math.floor(Date.now() / 1000)),
				NEO_CONV_POLL_SECONDS: "1",
				STUB_STATE: this.state,
				...opts.env,
			},
			encoding: "utf8",
			input: opts.input ?? "",
		});
		return spawned(r);
	}

	/** The environment of a run on the running system (the CLI, reencrypt-run.sh). */
	env(extra: Record<string, string> = {}): Record<string, string> {
		return {
			PATH: `${this.bin}:/usr/bin:/bin`,
			NEO_CONV_TESTING: "1",
			NEO_CONV_ROOT: this.root,
			NEO_CONV_NOW: String(Math.floor(Date.now() / 1000)),
			NEO_CONV_POLL_SECONDS: "1",
			NEO_PREBOOT_FILE_AS_DEVICE: "1",
			STUB_STATE: this.state,
			...extra,
		};
	}

	/** Runs a bash script of install/preboot on the fake running system. */
	script(
		file: string,
		args: string[] = [],
		opts: { input?: string; env?: Record<string, string> } = {},
	) {
		const r = spawnSync(TEST_BASH, [file, ...args], {
			env: this.env(opts.env),
			encoding: "utf8",
			input: opts.input ?? "",
		});
		return spawned(r);
	}

	/** Runs a script of install/preboot under dash when there is one (the initramfs has busybox ash), else sh. */
	sh(
		script: string,
		args: string[] = [],
		opts: { input?: string; env?: Record<string, string> } = {},
	) {
		const shell =
			existsSync("/usr/bin/dash") || existsSync("/bin/dash") ? "dash" : "sh";
		const r = spawnSync(shell, [script, ...args], {
			env: {
				PATH: `${this.bin}:/usr/bin:/bin`,
				NEO_CONV_TESTING: "1",
				NEO_PREBOOT_ROOT: this.root,
				STUB_STATE: this.state,
				...opts.env,
			},
			encoding: "utf8",
			input: opts.input ?? "",
		});
		return spawned(r);
	}

	cleanup(): void {
		rmSync(this.dir, { recursive: true, force: true });
	}

	private populate(opts: InplaceHostOptions): void {
		const partBytes = ROOT_SECTORS * 512;
		const used = opts.usedBytes ?? 20 * 1024 ** 3;
		// the host: UEFI, the unlock inputs, a database with fresh backups, memory
		mkdirSync(this.path("sys/firmware/efi"), { recursive: true });
		this.put("etc/neo/neo.env", "NEO_LOGIN_USER=user\n");
		this.put(
			"etc/neo/preboot/authorized_keys",
			'command="/neo-preboot/ssh-menu",no-port-forwarding ssh-ed25519 AAAAexample user@neo-host\n',
			0o600,
		);
		this.put("etc/neo/preboot/net.env", "IFACE=enp0s2\nMODE=dhcp\n", 0o600);
		this.put("etc/neo/unlock-tls/cert.pem", "cert\n");
		this.put("etc/neo/unlock-tls/key.pem", "key\n", 0o600);
		this.put(
			"etc/fstab",
			`UUID=${FS_UUID} / ext4 defaults 0 1\nUUID=ABCD-1234 /boot/efi vfat umask=0077 0 1\n`,
		);
		this.put(
			"proc/meminfo",
			"MemTotal: 8000000 kB\nMemAvailable: 6000000 kB\n",
		);
		this.put("opt/neo/node/bin/node", "#!/bin/sh\nexit 0\n", 0o755);
		mkdirSync(this.path("var/lib/neo"), { recursive: true });
		neoDb(this.path("var/lib/neo/neo.db"));
		mkdirSync(this.path("etc/libvirt/qemu"), { recursive: true });
		this.put(
			"etc/libvirt/qemu/vm.xml",
			"<domain><name>vm</name><uuid>11111111-2222-3333-4444-555555555555</uuid></domain>\n",
		);
		mkdirSync(this.path("boot/efi/EFI"), { recursive: true });
		// the disk as the stand-ins see it
		this.out("findmnt", "-no SOURCE /", `${ROOT_DEV}\n`);
		this.out("findmnt", "-no FSTYPE /", "ext4\n");
		this.out("findmnt", "-no FSTYPE,SOURCE /boot/efi", `vfat ${ESP_DEV}\n`);
		if (opts.bootSeparate) {
			this.out("findmnt", "-no SOURCE /boot", "/dev/sda3\n");
		} else {
			this.rc("findmnt", "-no SOURCE /boot", 1);
		}
		for (const dev of [ROOT_DEV, ESP_DEV]) {
			this.out("lsblk", `-dno TYPE ${dev}`, "part\n");
			this.out(
				"lsblk",
				`-nsrpo NAME,TYPE ${dev}`,
				`${dev} part\n${DISK} disk\n`,
			);
		}
		this.out("lsblk", `-dno TYPE ${DISK}`, "disk\n");
		this.out("lsblk", `-dno PTTYPE ${DISK}`, "gpt\n");
		this.out("lsblk", `-dno PARTUUID ${ROOT_DEV}`, `${ROOT_PARTUUID}\n`);
		this.out("lsblk", `-dno PARTUUID ${ESP_DEV}`, `${ESP_PARTUUID}\n`);
		this.out("lsblk", `-bdno SIZE ${ROOT_DEV}`, `${partBytes}\n`);
		this.out("lsblk", `-nro FSTYPE ${DISK}`, "vfat\next4\n");
		this.out("blkid", `-s UUID -o value ${ROOT_DEV}`, `${FS_UUID}\n`);
		this.out(
			"tune2fs",
			`-l ${ROOT_DEV}`,
			`Block size: ${BLOCK_SIZE}\nBlock count: ${partBytes / BLOCK_SIZE}\nFilesystem features: has_journal ext_attr\n`,
		);
		this.out(
			"resize2fs",
			`-P ${ROOT_DEV}`,
			`resize2fs 1.47.2 (1-Jan-2025)\nEstimated minimum size of the filesystem: ${Math.ceil((used * 1.1) / BLOCK_SIZE)}\n`,
		);
		this.out(
			"df",
			"-B1 --output=avail,used /",
			`      Avail        Used\n ${partBytes - used - 3 * 1024 ** 3} ${used}\n`,
		);
		// nothing is a mount point unless a test says so
		this.rc("mountpoint", "default", 1);
		// dropbear-initramfs is installed unless a test says otherwise
		this.out("dpkg-query", "default", "install ok installed");
		this.out("df", "-B1 --output=used /", `        Used\n ${used}\n`);
	}
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The unlock environment: an initramfs root with the fake disk of bin/preboot-inplace/fake-disk.sh. The ESP, the new boot partition and the root file
// system are plain folders below run/neo-preboot (the `mount` stand-in does not mount, so they are "mounted" from the start).

export const BOOT_FS_UUID = "5a7e1f3c-0000-4000-8000-b00700000001";
export const BOOT_GUID = "0FC63DAF-8483-4772-8E79-3D69D8477DE4";
const FAKE_DISK = join(
	REPO,
	"tests/unit-scripts/bin/preboot-inplace/fake-disk.sh",
);

export class Initramfs {
	readonly runDir: string;
	readonly journalFile: string;
	readonly table: string;
	readonly rootDevPath: string;

	constructor(
		readonly h: InplaceHost,
		opts: {
			step?: string;
			extra?: Record<string, string | number | boolean>;
		} = {},
	) {
		const r = h.root;
		this.runDir = join(r, "run/neo-preboot");
		this.journalFile = join(this.runDir, "esp/EFI/neod/inplace.json");
		this.table = join(h.state, "table");
		this.rootDevPath = join(r, "dev/disk/by-partuuid", ROOT_PARTUUID);
		h.put("neo-preboot/inplace.env", `ESP_PARTUUID=${ESP_PARTUUID}\n`);
		mkdirSync(join(r, "dev/disk/by-partuuid"), { recursive: true });
		for (const n of ["sda", "sda1", "sda2"])
			writeFileSync(join(r, "dev", n), "");
		symlinkSync("../../sda2", this.rootDevPath);
		symlinkSync("../../sda1", join(r, "dev/disk/by-partuuid", ESP_PARTUUID));
		for (const [n, start, size, num] of [
			["sda1", 2048, 2097152, 1],
			["sda2", ROOT_START, ROOT_SECTORS, 2],
		] as const) {
			h.put(`sys/class/block/${n}/start`, `${start}\n`);
			h.put(`sys/class/block/${n}/size`, `${size}\n`);
			h.put(`sys/class/block/${n}/partition`, `${num}\n`);
		}
		writeFileSync(
			this.table,
			[
				"label: gpt",
				`device: ${r}/dev/sda`,
				"unit: sectors",
				"",
				`${r}/dev/sda1 : start=        2048, size=     2097152, type=C12A7328-F81F-11D2-BA4B-00A0C93EC93B, uuid=${ESP_PARTUUID.toUpperCase()}, name="EFI"`,
				`${r}/dev/sda2 : start=     ${ROOT_START}, size=   ${ROOT_SECTORS}, type=${BOOT_GUID}, uuid=${ROOT_PARTUUID.toUpperCase()}, name="root"`,
				"",
			].join("\n"),
		);
		const dumpOut = join(h.state, "fx/out/sfdisk", stubKey(`-d ${r}/dev/sda`));
		mkdirSync(dirname(dumpOut), { recursive: true });
		symlinkSync(this.table, dumpOut);
		const D = this.rootDevPath;
		h.out("blkid", `-s UUID -o value ${D}`, `${FS_UUID}\n`);
		h.out("blkid", `-s TYPE -o value ${D}`, "ext4\n");
		this.setBlocks(ROOT_SECTORS / 8);
		h.put("proc/mounts", "");
		h.put("proc/sys/kernel/random/uuid", `${BOOT_PARTUUID.toUpperCase()}\n`);
		// the trees the mounts would show
		mkdirSync(join(this.runDir, "bootmnt"), { recursive: true });
		for (const [p, text] of [
			["boot/vmlinuz-6.12.0-test", "kernel\n"],
			["boot/initrd.img-6.12.0-test", "initrd\n"],
			["boot/config-6.12.0-test", "config\n"],
			["boot/grub/grub.cfg", "linux /boot/vmlinuz-6.12.0-test root=UUID=x\n"],
			["boot/grub/fonts/unicode.pf2", "font\n"],
			["boot/.hidden", "dot\n"],
			["boot/efi/EFI/stale", "must not be copied\n"],
			[
				"etc/fstab",
				`UUID=${FS_UUID} / ext4 defaults 0 1\nUUID=ABCD-1234 /boot/efi vfat umask=0077 0 1\n`,
			],
		] as const)
			h.put(`run/neo-preboot/rootmnt/${p}`, text);
		// the effects of the stand-ins on the fake disk
		const fx = (body: string) => `. ${FAKE_DISK}\n${body}`;
		h.effect("sfdisk", fx('fd_sfdisk "$@"'));
		h.effect("partx", fx('fd_partx "$@"'));
		h.effect(
			"resize2fs",
			`printf 'Block size: ${BLOCK_SIZE}\\nBlock count: %s\\n' "$2" >"${join(h.state, "fx/out/tune2fs", stubKey(`-l ${D}`))}"`,
		);
		h.effect(
			"mkfs.ext4",
			[
				'for _a in "$@"; do _dev="$_a"; done',
				'_k() { printf "%s" "$1" | LC_ALL=C tr -c "A-Za-z0-9.=,-" "_" | cut -c1-160; }',
				`_o="${join(h.state, "fx/out/blkid")}"`,
				'mkdir -p "$_o"',
				'echo ext4 >"$_o/$(_k "-s TYPE -o value $_dev")"',
				'echo neo-boot >"$_o/$(_k "-s LABEL -o value $_dev")"',
				`echo ${BOOT_FS_UUID} >"$_o/$(_k "-s UUID -o value $_dev")"`,
			].join("\n"),
		);
		this.setJournal(opts.step ?? "split-requested", opts.extra ?? {});
		// a plain ext4 partition: `cryptsetup isLuks` says no, until `reencrypt --init-only` has run (its effect: the header is there, the record is
		// copied for the test to see in which step it was called)
		h.rc("cryptsetup", `isLuks -- ${D}`, 1);
		h.effect(
			"cryptsetup",
			[
				'case "$1" in',
				"reencrypt)",
				`	cp "${this.journalFile}" "${join(h.state, "journal-at-reencrypt")}"`,
				`	echo 0 >"${join(h.state, "fx/rc/cryptsetup", stubKey(`isLuks -- ${D}`))}"`,
				"	;;",
				"esac",
			].join("\n"),
		);
	}

	/** the partition is LUKS from now on (a header written by `reencrypt --init-only`, or found at a boot) */
	setLuks(yes = true): void {
		this.h.rc("cryptsetup", `isLuks -- ${this.rootDevPath}`, yes ? 0 : 1);
	}

	setBlocks(count: number): void {
		this.h.out(
			"tune2fs",
			`-l ${this.rootDevPath}`,
			`Block size: ${BLOCK_SIZE}\nBlock count: ${count}\n`,
		);
	}

	setJournal(
		step: string,
		extra: Record<string, string | number | boolean> = {},
	): void {
		mkdirSync(dirname(this.journalFile), { recursive: true });
		const o: Record<string, string | number | boolean> = {
			version: 1,
			step,
			partUuid: ROOT_PARTUUID,
			fsUuid: FS_UUID,
			bootMiB: 1024,
			espPartUuid: ESP_PARTUUID,
			at: Date.now(),
			...extra,
		};
		writeFileSync(
			this.journalFile,
			`{${Object.entries(o)
				.map(([k, v]) => `"${k}":${typeof v === "string" ? `"${v}"` : v}`)
				.join(",")}}\n`,
		);
	}

	journal(): Record<string, string> {
		const o: Record<string, string> = {};
		const text = readFileSync(this.journalFile, "utf8").trim();
		for (const m of text.replace(/^\{|\}$/g, "").matchAll(/"(\w+)":([^,}]*)/g))
			o[m[1] as string] = (m[2] as string).replace(/^"|"$/g, "");
		return o;
	}

	tableLines(): string[] {
		return readFileSync(this.table, "utf8")
			.split("\n")
			.filter((l) => l.startsWith(this.h.root));
	}
	sys(name: string, file: string): string {
		const f = join(this.h.root, "sys/class/block", name, file);
		return existsSync(f) ? readFileSync(f, "utf8").trim() : "";
	}
	rootmnt(p: string): string {
		return readFileSync(join(this.runDir, "rootmnt", p), "utf8");
	}
	bootmnt(p: string): string {
		return readFileSync(join(this.runDir, "bootmnt", p), "utf8");
	}
	bootmntExists(p: string): boolean {
		return existsSync(join(this.runDir, "bootmnt", p));
	}

	/** `sh inplace-boot.sh <cmd>` as the local-top script runs it */
	boot(
		cmd = "run",
		opts: { input?: string; env?: Record<string, string> } = {},
	) {
		return this.h.sh(BOOT_SH, [cmd], opts);
	}
}
