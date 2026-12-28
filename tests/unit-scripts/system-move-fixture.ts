import { spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Harness, type RunResult } from "./conversion-fixture.js";
import { neoDb } from "./conversion-visit.js";
import { TEST_BASH } from "./test-bash.js";

// A harness for the system move (install/tools/system-move/*.sh): the scripts run for real against a fake root (NEO_CONV_ROOT) and the stand-in
// tests/unit-scripts/bin/system-move/stub for every command that touches a disk, the firmware or the system. It builds on the conversion harness
// (the same fake root, the same fx/ folder and `calls` file). The world: the old disk `sda` (SATA, ESP + root, serial NEOSSD000001) holds the
// running system and the new disk `nvme0n1` (953.9 GiB, serial NEOMOVE000002) is empty.

const REPO = fileURLToPath(new URL("../..", import.meta.url));
export const MOVE_STUB = join(REPO, "tests/unit-scripts/bin/system-move/stub");

const COMMANDS = [
	"uname",
	"id",
	"hostname",
	"sleep",
	"sync",
	"partprobe",
	"udevadm",
	"chown",
	"blkdiscard",
	"lsblk",
	"findmnt",
	"mountpoint",
	"mount",
	"flock",
	"umount",
	"cryptsetup",
	"sfdisk",
	"wipefs",
	"blkid",
	"mkfs.vfat",
	"mkfs.ext4",
	"fallocate",
	"mkswap",
	"shred",
	"rsync",
	"systemctl",
	"virsh",
	"docker",
	"df",
	"du",
	"chroot",
	"efibootmgr",
	"grub-install",
	"update-grub",
	"update-initramfs",
	"lsinitramfs",
	"neo-preboot",
	"dpkg-query",
	"apt-get",
	"apt-cache",
	"mokutil",
	"smartctl",
	"getent",
	"dd",
	"parted",
	"resize2fs",
	"tune2fs",
	"e2fsck",
	"chattr",
];

export const OLD = "/dev/sda";
export const NEW = "/dev/nvme0n1";
export const NEW_BYTES = 1024209543168;
export const OLD_SERIAL = "NEOSSD000001";
export const NEW_SERIAL = "NEOMOVE000002";
export const OLD_ROOT_UUID = "11111111-aaaa-4bbb-8ccc-000000000001";
export const OLD_ESP_UUID = "AAAA-0001";
export const OLD_ESP_PARTUUID = "aaaaaaaa-0000-4000-8000-000000000001";
export const PW = "correct horse battery";
/** A fixed password and what the stand-in's `next` counters make of the new disk (table f00d0001, partitions 1 to 3). */
export const NEW_PARTUUID = (n: number, i: number) =>
	`f00d${String(n).padStart(4, "0")}-0000-4000-8000-${String(i).padStart(12, "0")}`;

export interface Move {
	h: Harness;
	run(
		args: string[],
		stdin?: string[],
		env?: Record<string, string | undefined>,
	): RunResult;
	/** `prepare` for the mode with the typed lines; throws when it fails */
	prepare(mode: "plain" | "encrypted", extra?: string[]): RunResult;
	/** a power cut and the boot after it */
	reboot(): void;
	/**
	 * After a cut-over: the same fake root now plays the new disk after its first boot. / is on the new root partition (or on the opened volume), the
	 * record is the new root's (role target, state trial), nothing is held back, the services run.
	 */
	asNewDisk(mode: "plain" | "encrypted"): void;
	/** sources move.sh and runs a bash snippet (the functions of the tool, called directly) */
	call(
		body: string,
		stdin?: string[],
		env?: Record<string, string | undefined>,
	): RunResult;
	/** the calls of the move itself, without the lsblk/findmnt questions */
	writes(): string[];
	efi(): string;
	record(key: string): string;
	hasRecord(): boolean;
	file(rel: string): string;
	exists(rel: string): boolean;
	put(rel: string, content: string, mode?: number): void;
	cleanup(): void;
}

export function moveHost(): Move {
	const h = new Harness({ stub: MOVE_STUB, commands: COMMANDS });
	// the scripts of the move and the preboot lib, as in a release
	cpSync(
		join(REPO, "install/tools/system-move"),
		join(h.install, "tools/system-move"),
		{ recursive: true },
	);
	cpSync(join(REPO, "install/preboot"), join(h.install, "preboot"), {
		recursive: true,
	});
	chmodSync(join(h.install, "tools/system-move/move.sh"), 0o755);
	// the old disk
	const sda = (k: string, v: string) => h.set(`lsblk/sda.${k}`, v);
	sda("TYPE", "disk");
	sda("TRAN", "sata");
	sda("SERIAL", OLD_SERIAL);
	sda("MODEL", "M.2 SSD");
	sda("SIZE", "512110190592");
	sda("PTTYPE", "gpt");
	sda("PTUUID", "aaaaaaaa-0000-4000-8000-000000000000");
	h.set(
		"lsblk-parts/sda",
		[
			"sda disk 0 512110190592",
			"sda1 part 2048 1023410176",
			"sda2 part 2000896 510000000000",
			"",
		].join("\n"),
	);
	h.set("lsblk/sda1.TYPE", "part");
	h.set("lsblk/sda1.PKNAME", "sda");
	h.set("lsblk/sda1.FSTYPE", "vfat");
	h.set("lsblk/sda1.UUID", OLD_ESP_UUID);
	h.set("lsblk/sda1.PARTUUID", OLD_ESP_PARTUUID);
	h.set("lsblk/sda2.TYPE", "part");
	h.set("lsblk/sda2.PKNAME", "sda");
	h.set("lsblk/sda2.FSTYPE", "ext4");
	h.set("lsblk/sda2.UUID", OLD_ROOT_UUID);
	h.set("lsblk/sda2.PARTUUID", "aaaaaaaa-0000-4000-8000-000000000002");
	// the new disk: nothing on it
	const nv = (k: string, v: string) => h.set(`lsblk/nvme0n1.${k}`, v);
	nv("TYPE", "disk");
	nv("TRAN", "nvme");
	nv("SERIAL", NEW_SERIAL);
	nv("MODEL", "NVMe SSD");
	nv("SIZE", String(NEW_BYTES));
	// what / and /boot/efi are
	h.set("findmnt/SOURCE_", "/dev/sda2");
	h.set("findmnt/FSTYPE_", "ext4");
	h.set("findmnt/UUID_", OLD_ROOT_UUID);
	h.set("findmnt/SOURCE_boot_efi", "/dev/sda1");
	h.set("findmnt/UUID_boot_efi", OLD_ESP_UUID);
	// the running system
	const put = (rel: string, text: string, mode?: number) => {
		const f = join(h.root, rel);
		mkdirSync(dirname(f), { recursive: true });
		writeFileSync(f, text);
		if (mode !== undefined) chmodSync(f, mode);
	};
	put(
		"etc/fstab",
		[
			`UUID=${OLD_ROOT_UUID} / ext4 errors=remount-ro 0 1`,
			`UUID=${OLD_ESP_UUID} /boot/efi vfat umask=0077 0 1`,
			"192.168.1.5:/export /mnt/neo/share nfs defaults 0 0",
			"",
		].join("\n"),
	);
	put(
		"etc/default/grub",
		'GRUB_DEFAULT=0\nGRUB_CMDLINE_LINUX_DEFAULT="quiet"\n',
	);
	put("etc/initramfs-tools/initramfs.conf", "MODULES=most\nBUSYBOX=auto\n");
	put("etc/hostname", "neo-host\n");
	put("boot/vmlinuz-6.12.0", "kernel\n");
	put("boot/initrd.img-6.12.0", "initramfs\n");
	put(
		"boot/grub/grub.cfg",
		`linux /vmlinuz-6.12.0 root=UUID=${OLD_ROOT_UUID}\n`,
	);
	put("boot/efi/EFI/debian/shimx64.efi", "shim\n");
	neoDb(join(h.root, "var/lib/neo/neo.db"));
	// units that exist on this host (the hold-back writes drop-ins for the installed ones only)
	put("etc/systemd/system/docker.service", "[Unit]\n");
	put("etc/systemd/system/neo.service", "[Unit]\n");
	// verify.sh of the release (the exit code is fx/verify-rc)
	put(
		"../install/verify.sh",
		'#!/bin/bash\necho "verify" >>"$STUB_STATE/calls"\nexit "$(cat "$STUB_STATE/fx/verify-rc" 2>/dev/null || echo 0)"\n',
		0o755,
	);
	mkdirSync(join(h.root, "sys/firmware/efi"), { recursive: true });
	mkdirSync(join(h.root, "sys/class/block/sda/queue"), { recursive: true });
	h.set(
		"efi",
		[
			"BootCurrent: 0001",
			"Timeout: 1 seconds",
			"BootOrder: 0001,0000",
			`Boot0000* Windows Boot Manager\tHD(1,GPT,${OLD_ESP_PARTUUID},0x800,0x100000)/File(\\EFI\\Microsoft\\Boot\\bootmgfw.efi)`,
			`Boot0001* debian\tHD(1,GPT,${OLD_ESP_PARTUUID},0x800,0x100000)/File(\\EFI\\debian\\shimx64.efi)`,
			"",
		].join("\n"),
	);
	h.set(
		"dpkg-installed",
		"shim-signed\ngrub-efi-amd64-signed\ndropbear-initramfs\n",
	);
	h.set("active", "docker.service\nneo.service\n");
	h.set(
		"lsinitramfs-default",
		"usr/lib/modules/6.12.0/kernel/drivers/nvme/host/nvme.ko",
	);

	const move = join(h.install, "tools/system-move/move.sh");
	const spawn = (
		argv: string[],
		stdin: string[],
		env: Record<string, string | undefined>,
	): RunResult => {
		const r = spawnSync(TEST_BASH, argv, {
			encoding: "utf8",
			input: stdin.length > 0 ? `${stdin.join("\n")}\n` : "",
			env: {
				PATH: `${h.bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
				HOME: h.base,
				NEO_CONV_TESTING: "1",
				NEO_CONV_ROOT: h.root,
				NEO_CONV_POLL_SECONDS: "1",
				NEO_CONV_VM_WAIT_SECONDS: "1",
				STUB_STATE: h.state,
				...env,
			},
		});
		return { status: r.status, stdout: r.stdout, stderr: r.stderr };
	};
	return {
		h,
		run(args, stdin = [], env = {}) {
			return spawn([move, ...args], stdin, env);
		},
		prepare(mode, extra = []) {
			const typed =
				mode === "encrypted"
					? [NEW_SERIAL, "encrypt the new disk", PW, PW]
					: [NEW_SERIAL];
			const r = spawn(
				[move, "prepare", "--from", OLD, "--to", NEW, `--${mode}`, ...extra],
				typed,
				{},
			);
			if (r.status !== 0)
				throw new Error(`prepare failed: ${r.stdout}\n${r.stderr}`);
			return r;
		},
		reboot() {
			// a power cut and the boot after it: mounts and mappers are gone, the disks keep what they hold
			writeFileSync(join(h.state, "mounts"), "");
			rmSync(join(h.root, "dev/mapper"), { recursive: true, force: true });
			mkdirSync(join(h.root, "dev/mapper"), { recursive: true });
		},
		asNewDisk(mode) {
			const newRoot = join(h.root, "mnt/neo-move/root");
			writeFileSync(
				join(h.root, "etc/neo/system-move.json"),
				readFileSync(join(newRoot, "etc/neo/system-move.json")),
			);
			rmSync(join(h.root, "etc/neo/system-move-superseded"), { force: true });
			for (const u of ["docker.service", "neo.service"])
				rmSync(join(h.root, "etc/systemd/system", `${u}.d`), {
					recursive: true,
					force: true,
				});
			writeFileSync(join(h.state, "mounts"), "");
			if (mode === "encrypted") {
				h.set("findmnt/SOURCE_", "/dev/mapper/neo-root");
				h.set("lsblk/neo-root.TYPE", "crypt");
				h.set("lsblk/neo-root.PKNAME", "nvme0n1p3");
				mkdirSync(join(h.root, "run/neo-preboot"), { recursive: true });
				writeFileSync(join(h.root, "run/neo-preboot/opened"), "1\n");
			} else {
				h.set("findmnt/SOURCE_", "/dev/nvme0n1p3");
			}
			h.set("findmnt/SOURCE_boot_efi", "/dev/nvme0n1p1");
			h.set("active", "docker.service\nneo.service\n");
		},
		call(body, stdin = [], env = {}) {
			return spawn(
				[
					"-c",
					`set -euo pipefail\n. "${move}"\nmove_refuse_overrides\n${body}\n`,
				],
				stdin,
				env,
			);
		},
		writes() {
			return h
				.calls()
				.filter(
					(c) => !/^(lsblk|findmnt|df|du|blkid|systemctl is-active)/.test(c),
				);
		},
		efi() {
			return readFileSync(join(h.fx, "efi"), "utf8");
		},
		record(key) {
			const r = spawnSync(
				TEST_BASH,
				[
					"-c",
					`NEO_CONV_TESTING=1 . "${join(h.install, "tools/state-lock/common.sh")}"; . "${join(h.install, "tools/system-move/lib.sh")}"; move_record_get "${join(h.root, "etc/neo/system-move.json")}" "${key}"`,
				],
				{ encoding: "utf8" },
			);
			return r.stdout;
		},
		hasRecord() {
			return existsSync(join(h.root, "etc/neo/system-move.json"));
		},
		file(rel) {
			return readFileSync(join(h.root, rel), "utf8");
		},
		exists(rel) {
			return existsSync(join(h.root, rel));
		},
		put,
		cleanup() {
			h.cleanup();
		},
	};
}
