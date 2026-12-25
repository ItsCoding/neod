import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect } from "vitest";
import { Harness, type RunResult } from "./conversion-fixture.js";

// The visit of phase 2 as a fixture, shared by the tests of convert.sh and rollback.sh: phase 1 has run (prepare-usb.sh on the stand-ins), and the
// NUC's powered-off root is a mounted file system with the files the checks and the wiring look at.
export const PW = "correct horse battery";
export const SERIAL = "USB-SERIAL-1";
let keys: { cert: string; key: string; ssh: string };
let keyDir: string;

beforeAll(() => {
	keyDir = mkdtempSync(join(tmpdir(), "neo-conv-keys-"));
	const run = (cmd: string, args: string[]) => {
		const r = spawnSync(cmd, args, { encoding: "utf8" });
		if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr}`);
	};
	run("openssl", [
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-keyout",
		join(keyDir, "k.pem"),
		"-out",
		join(keyDir, "c.pem"),
		"-days",
		"90",
		"-subj",
		"/CN=neo.example.org",
	]);
	run("ssh-keygen", [
		"-t",
		"ed25519",
		"-N",
		"",
		"-f",
		join(keyDir, "id"),
		"-q",
	]);
	keys = {
		cert: readFileSync(join(keyDir, "c.pem"), "utf8"),
		key: readFileSync(join(keyDir, "k.pem"), "utf8"),
		ssh: readFileSync(join(keyDir, "id.pub"), "utf8"),
	};
});
afterAll(() => rmSync(keyDir, { recursive: true, force: true }));

export let h: Harness;

export const testKeys = () => keys;

export const NUC = "mnt/neo-root";
export const STAGING = "mnt/neo-staging";
export const NEWSTATE = "mnt/neo-newstate";
export const key = (path: string) => path.replaceAll("/", "_");
export const nuc = (rel: string) => join(h.root, NUC, rel);
export const staging = (rel = "") => join(h.root, STAGING, rel);
export const newstate = (rel = "") => join(h.root, NEWSTATE, rel);

// The disk as parted prints it before the conversion, after the shrink (partition 2 ends 64 GiB + 16 MiB after its start) and after the new
// partition is made behind it (it starts at the next MiB and runs to the end of the disk).
export const ROOT_START = 538968064;
export const ROOT_END_BEFORE = 500106813439;
export const ROOT_END_AFTER =
	ROOT_START + 64 * 1024 ** 3 + 16 * 1024 * 1024 - 1;
export const NEW_START = ROOT_END_AFTER + 1;
export const NEW_SIZE = ROOT_END_BEFORE + 1 - NEW_START;
const head = [
	"BYTES",
	"/dev/sda:500107862016B:scsi:512:512:gpt:Model:;",
	"1:1048576B:538968063B:537919488B:fat32::boot, esp;",
];
export const PARTED_BEFORE = [
	...head,
	`2:${ROOT_START}B:${ROOT_END_BEFORE}B:${ROOT_END_BEFORE + 1 - ROOT_START}B:ext4::;`,
].join("\n");
export const PARTED_AFTER_RESIZE = [
	...head,
	`2:${ROOT_START}B:${ROOT_END_AFTER}B:${ROOT_END_AFTER + 1 - ROOT_START}B:ext4::;`,
].join("\n");
export const PARTED_AFTER_MKPART = `${PARTED_AFTER_RESIZE}\n3:${NEW_START}B:${ROOT_END_BEFORE}B:${NEW_SIZE}B::neo-state:;`;

export const RECENT = () => Date.now() - 2 * 3_600_000;
export const VM_UUID = "11111111-2222-3333-4444-555555555555";

/** neo's database as the backup check reads it: the marker the tests read as the state, a stack and a VM, and their last successful backups. */
/** An app on a second computer: a row of the same table, never backed up (docs/second-box.md). */
export function otherBoxStack(path: string): void {
	const r = spawnSync(
		"sqlite3",
		[path, "insert into stack values('s2','shelf','box-2');"],
		{ encoding: "utf8" },
	);
	if (r.status !== 0) throw new Error(`sqlite3 failed: ${r.stderr}`);
}

export function neoDb(
	path: string,
	opts: {
		stackBackupAt?: number | null;
		vmBackupAt?: number | null;
		/** the stored backup settings of the stack `web` (JSON as neo writes it); none when absent */
		stackConfig?: string;
	} = {},
) {
	const stackAt =
		opts.stackBackupAt === undefined ? RECENT() : opts.stackBackupAt;
	const vmAt = opts.vmBackupAt === undefined ? RECENT() : opts.vmBackupAt;
	rmSync(path, { force: true });
	const sql = [
		"create table marker(v text);",
		"insert into marker values('database v2 written after phase 1');",
		"create table stack(id text primary key, name text, box text not null default 'local');",
		"insert into stack(id, name) values('s1','web');",
		"create table backup_stack(stack_id text primary key, config text not null, updated_at integer not null);",
		opts.stackConfig === undefined
			? ""
			: `insert into backup_stack values('s1','${opts.stackConfig}',1);`,
		"create table docker_backup_run(id text, stack_id text, kind text, result text, at integer);",
		"create table vm_backup(id text, machine_uuid text, state text, finished_at integer);",
		stackAt === null
			? ""
			: `insert into docker_backup_run values('r1','s1','backup','succeeded',${stackAt});`,
		vmAt === null
			? ""
			: `insert into vm_backup values('b1','${VM_UUID}','succeeded',${vmAt});`,
	].join("\n");
	const r = spawnSync("sqlite3", [path, sql], { encoding: "utf8" });
	if (r.status !== 0) throw new Error(`sqlite3 failed: ${r.stderr}`);
}

/** The phase-1 volume (prepare-usb.sh ran) and the NUC's powered-off root, with everything the checks look at. */
export let phase1: RunResult;

export function visit(
	opts: {
		realReadableRoot?: boolean;
		/** changes the host before phase 1 runs (its database, for one) */
		beforePhase1?: (h: Harness) => void;
	} = {},
) {
	h = new Harness(opts);
	opts.beforePhase1?.(h);
	h.set("active", "neo.service\ndocker.service\n");
	h.set(
		`findmnt/SOURCE${key(join(h.root, STAGING))}`,
		join(h.root, "dev/mapper/neo-staging"),
	);
	// phase 1
	let r = h.run(
		"prepare-usb.sh",
		["--usb", "/dev/sdb"],
		[SERIAL, PW, PW, "stop neo"],
	);
	expect(r.status, r.stderr).toBe(0);
	phase1 = r;
	h.set("vms", "");
	// the NUC at the visit: its root is a partition of the internal disk, the USB disk is the one phase 1 filled
	const conv = readFileSync(staging("conversion.env"), "utf8");
	expect(conv).toContain("ROOT_FS_UUID=1111-root-uuid");
	appendFileSync(join(h.state, "mounts"), "");
	h.set("lsblk/sda.TYPE", "disk");
	h.set("lsblk/sda.PTTYPE", "gpt");
	h.set("lsblk/sda.SIZE", "500107862016");
	h.set("lsblk/sda2.UUID", "1111-root-uuid");
	h.set("lsblk/sda3.TYPE", "part");
	h.set("lsblk/sda3.PKNAME", "sda");
	h.set("lsblk/sda3.PARTUUID", "bbbbbbbb-0000-0000-0000-000000000003");
	h.set("lsblk/sda3.PARTLABEL", "neo-state");
	h.set("parted-print", PARTED_BEFORE);
	h.set("parted-print-after-resize", PARTED_AFTER_RESIZE);
	h.set("parted-print-after-mkpart", PARTED_AFTER_MKPART);
	// what the kernel sees (512 byte sectors): the root after the shrink, the new partition
	for (const [name, start, size] of [
		["sda2", ROOT_START, ROOT_END_AFTER + 1 - ROOT_START],
		["sda3", NEW_START, NEW_SIZE],
	] as const) {
		mkdirSync(join(h.root, "sys/class/block", name), { recursive: true });
		writeFileSync(
			join(h.root, "sys/class/block", name, "start"),
			`${start / 512}\n`,
		);
		writeFileSync(
			join(h.root, "sys/class/block", name, "size"),
			`${size / 512}\n`,
		);
	}
	// the kernel's setting for the zero fill of step 4 (convert.sh stops where it is missing: review 15, N4)
	mkdirSync(join(h.root, "sys/fs/ext4/sda2"), { recursive: true });
	writeFileSync(join(h.root, "sys/fs/ext4/sda2/reserved_clusters"), "4096\n");
	h.set(`findmnt/SOURCE${key(join(h.root, NUC))}`, "/dev/sda2");
	// the NUC's root as a mounted file system: its state (newer than the USB copy), the files the checks and the wiring need
	for (const [path, content] of Object.entries({
		"var/lib/neo/neo.db": "",
		"var/lib/neo/sub/file.txt": "file\n",
		"home/user/note.txt": "note\n",
		"etc/neo/neo.env": "NEO_LOGIN_USER=user\nNEO_FEATURES=home\n",
		"var/log/syslog": "log\n",
		"etc/libvirt/qemu/secretvm.xml": `<domain><name>secretvm</name><uuid>${VM_UUID}</uuid></domain>\n`,
		"boot/vmlinuz-6.12.0": "kernel",
		"etc/fstab":
			"UUID=1111-root-uuid / ext4 defaults 0 1\n/swapfile none swap sw 0 0\n",
		swapfile: "old swap",
		"etc/ssh/authorized_keys/user": keys.ssh,
		"etc/neo/unlock-tls/cert.pem": keys.cert,
		"etc/neo/unlock-tls/key.pem": keys.key,
		"etc/systemd/system/mnt-neo-secretshare.mount":
			"[Mount]\nWhat=nas:/secretshare\n",
		"etc/systemd/system/mnt-neo-secretshare.automount": "[Automount]\n",
		"etc/ssh/sshd_config.d/50-neo-state.conf":
			"AuthorizedKeysFile /etc/ssh/authorized_keys/%u .ssh/authorized_keys\n",
	})) {
		mkdirSync(join(h.root, NUC, path, ".."), { recursive: true });
		writeFileSync(nuc(path), content);
	}
	neoDb(nuc("var/lib/neo/neo.db"));
	// the opener's cryptsetup on the NUC's root (the lockout check looks for it: final review M2)
	mkdirSync(nuc("usr/sbin"), { recursive: true });
	writeFileSync(nuc("usr/sbin/cryptsetup"), "#!/bin/sh\n");
	chmodSync(nuc("usr/sbin/cryptsetup"), 0o755);
	mkdirSync(nuc("etc/systemd/system/multi-user.target.wants"), {
		recursive: true,
	});
	// the unit files of the units this host has (the stand-in systemctl reads them below the root of a chroot or of --root: review 12, I-A)
	mkdirSync(nuc("usr/lib/systemd/system"), { recursive: true });
	for (const unit of UNITS_IN_TEST)
		writeFileSync(nuc(`usr/lib/systemd/system/${unit}`), "[Unit]\n");
	// phase 1 ended, the stick is in the NUC: the disks are not mounted, the mapper is closed
	writeFileSync(join(h.state, "mounts"), "");
	r = { status: 0, stdout: "", stderr: "" };
	return h;
}

/** The units of the fixture's units.list (conversion-fixture.ts, UNITS_LIST), sorted: what the hold-back covers (review 11, m-6). */
export const UNITS_IN_TEST = [
	"docker.service",
	"neo-helper.service",
	"neo.service",
];

export const args = ["--root", "/dev/sda2", "--usb", "/dev/sdb"];
// the password of the USB volume, the new password twice (asked in step 1, before anything is deleted), the first phrase, the Enter of step 2, the
// Enter of step 3 and its phrase (the window), the Enters of steps 4, 5, 6 and 7
export const WINDOW = "the USB is the only copy";
export const ALL = [PW, PW, PW, "convert sda2", "", "", WINDOW, "", "", "", ""];

export const stateFiles = () => [
	"var/lib/neo/neo.db",
	"var/lib/neo/sub/file.txt",
	"home/user/note.txt",
	"etc/neo/neo.env",
];
export function rootStillWhole() {
	return (
		stateFiles().every(
			(f) => existsSync(nuc(f)) && statSync(nuc(f)).size > 0,
		) && existsSync(nuc("swapfile"))
	);
}
export const DELETING = /^(shred|fstrim)/;

/** A converted NUC: the NAS link and an enabled unit existed before, the conversion ran to the end. */
export function converted(a: string[] = args, stdin: string[] = ALL) {
	visit();
	mkdirSync(nuc("etc/systemd/system/multi-user.target.wants"), {
		recursive: true,
	});
	symlinkSync(
		"/etc/systemd/system/mnt-neo-secretshare.automount",
		nuc(
			"etc/systemd/system/multi-user.target.wants/mnt-neo-secretshare.automount",
		),
	);
	symlinkSync(
		"/etc/systemd/system/neo.service",
		nuc("etc/systemd/system/multi-user.target.wants/neo.service"),
	);
	const r = h.run("convert.sh", a, stdin);
	expect(r.status, r.stderr).toBe(0);
	// the last step ran: not only an exit 0 (review 11, I3)
	expect(r.stderr).toContain("The NUC is converted");
	// the encrypted partition is known to the partition table now
	h.set(
		"lsblk/sda.NAME,PARTUUID",
		"sda bbbb\nsda3 bbbbbbbb-0000-0000-0000-000000000003\n",
	);
	return r;
}

/** A hash of every file below a folder (names and content). */
export const hashTree = (dir: string): string => {
	const hash = createHash("sha256");
	const walk = (d: string) => {
		for (const name of readdirSync(d).sort()) {
			const p = join(d, name);
			if (lstatSync(p).isDirectory()) walk(p);
			else hash.update(`${p}\n${readFileSync(p)}\n`);
		}
	};
	walk(dir);
	return hash.digest("hex");
};

/** A reboot after a power cut: the mappers and mounts of the killed run are gone. */
export function afterPowerCut() {
	for (const m of ["neo-staging", "neo-state"])
		rmSync(join(h.root, "dev/mapper", m), { force: true });
	writeFileSync(join(h.state, "mounts"), "");
}

/** The calls that are not `find` (the stand-in logs every walk of a tree). */
export const callsWithoutFind = () =>
	h.calls().filter((c) => !c.startsWith("find "));

/**
 * A GPT with partitions 1 and 3 (2 was deleted once): the root is partition 3 and parted gives the new one the number 2.
 * Returns the arguments of convert.sh and rollback.sh for it.
 */
export function gapLayout() {
	visit();
	// the root is sda3 now; it carries what phase 1 recorded for the root
	h.set("lsblk/sda3.UUID", "1111-root-uuid");
	h.set("lsblk/sda3.PARTUUID", "aaaaaaaa-0000-0000-0000-000000000002");
	h.set("lsblk/sda3.PARTLABEL", "");
	h.set("lsblk/sda2.UUID", "");
	h.set("lsblk/sda2.TYPE", "part");
	h.set("lsblk/sda2.PKNAME", "sda");
	h.set("lsblk/sda2.PARTUUID", "bbbbbbbb-0000-0000-0000-000000000003");
	h.set("lsblk/sda2.PARTLABEL", "neo-state");
	h.set("lsblk/sda2.FSTYPE", "");
	const head = PARTED_BEFORE.split("\n").slice(0, 3);
	const root = (end: number) =>
		`3:${ROOT_START}B:${end}B:${end + 1 - ROOT_START}B:ext4::;`;
	h.set("parted-print", [...head, root(ROOT_END_BEFORE)].join("\n"));
	h.set(
		"parted-print-after-resize",
		[...head, root(ROOT_END_AFTER)].join("\n"),
	);
	h.set(
		"parted-print-after-mkpart",
		[
			...head,
			`2:${NEW_START}B:${ROOT_END_BEFORE}B:${NEW_SIZE}B::neo-state:;`,
			root(ROOT_END_AFTER),
		].join("\n"),
	);
	h.set(`findmnt/SOURCE${key(join(h.root, NUC))}`, "/dev/sda3");
	const sys = (name: string, start: number, size: number) => {
		mkdirSync(join(h.root, "sys/class/block", name), { recursive: true });
		writeFileSync(
			join(h.root, "sys/class/block", name, "start"),
			`${start / 512}\n`,
		);
		writeFileSync(
			join(h.root, "sys/class/block", name, "size"),
			`${size / 512}\n`,
		);
	};
	sys("sda3", ROOT_START, ROOT_END_AFTER + 1 - ROOT_START);
	sys("sda2", NEW_START, NEW_SIZE);
	mkdirSync(join(h.root, "sys/fs/ext4/sda3"), { recursive: true });
	writeFileSync(join(h.root, "sys/fs/ext4/sda3/reserved_clusters"), "4096\n");
	return {
		args: ["--root", "/dev/sda3", "--usb", "/dev/sdb"],
		stdin: ALL.map((l) => (l === "convert sda2" ? "convert sda3" : l)),
	};
}
