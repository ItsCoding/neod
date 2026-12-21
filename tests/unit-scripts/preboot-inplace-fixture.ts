import { spawnSync } from "node:child_process";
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
];

/** the file name the stub looks for: the arguments with every character outside A-Za-z0-9.=,- turned into `_` */
export const stubKey = (args: string): string =>
	args.replace(/[^A-Za-z0-9.=,-]/g, "_");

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
		"create table stack(id text primary key, name text);",
		"insert into stack values('s1','web');",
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
		return {
			status: r.status,
			signal: r.signal,
			stdout: r.stdout,
			stderr: r.stderr,
		};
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
		return {
			status: r.status,
			signal: r.signal,
			stdout: r.stdout,
			stderr: r.stderr,
		};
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
			this.out("lsblk", `-no PKNAME ${dev}`, "sda\n");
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
		this.out("df", "-B1 --output=used /", `        Used\n ${used}\n`);
	}
}
