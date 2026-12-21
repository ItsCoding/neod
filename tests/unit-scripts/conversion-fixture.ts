import { spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TEST_BASH } from "./test-bash.js";

// A harness for the conversion tools (install/tools/state-lock/*.sh): the scripts run for real, against a fake root (NEO_CONV_ROOT) and stand-ins
// for every command that touches a disk or the system (tests/unit-scripts/bin/conversion/stub, linked under the names of the commands).
// What the stand-ins answer is a file below `fx/`; every call is a line in `calls`.

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const STUB = join(REPO, "tests/unit-scripts/bin/conversion/stub");

const STUBBED = [
	"dd",
	"dumpe2fs",
	"diskutil",
	"losetup",
	"sgdisk",
	"fdisk",
	"sfdisk",
	"mkfs",
	"mkfs.ext2",
	"mkfs.ext3",
	"mkfs.vfat",
	"uname",
	"id",
	"lsblk",
	"findmnt",
	"mountpoint",
	"mount",
	"umount",
	"cryptsetup",
	"rsync",
	"systemctl",
	"virsh",
	"df",
	"sshd",
	"chroot",
	"getent",
	"groupadd",
	"usermod",
	"install",
	"tailscale",
	"node",
	"base32",
	"fallocate",
	"mkswap",
	"blkdiscard",
	"partprobe",
	"udevadm",
	"e2fsck",
	"resize2fs",
	"fstrim",
	"mkfs.ext4",
	"wipefs",
	"shred",
	"sync",
	"parted",
	"chown",
	"sleep",
	"getfattr",
	"find",
	"blkid",
	"tune2fs",
];

export const BIND_LIST = [
	"dir /var/lib/neo",
	"dir /etc/libvirt",
	"dir /home",
	"file /etc/neo/neo.env",
	"dir /var/log",
	"",
].join("\n");

export const UNITS_LIST = [
	"docker.service",
	"neo.service",
	"neo-helper.service ondemand",
	"",
].join("\n");

export interface RunResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

export class Harness {
	readonly base: string;
	readonly root: string;
	readonly state: string;
	readonly fx: string;
	readonly bin: string;
	readonly install: string;
	readonly tools: string;

	constructor(
		opts: {
			realList?: boolean;
			realReadableRoot?: boolean;
			/** another stand-in (default: the conversion's) and the commands it is linked under (default: STUBBED) */
			stub?: string;
			commands?: string[];
		} = {},
	) {
		this.base = mkdtempSync(join(tmpdir(), "neo-conv-"));
		this.root = join(this.base, "root");
		this.state = join(this.base, "state");
		this.fx = join(this.state, "fx");
		this.bin = join(this.base, "bin");
		this.install = join(this.base, "install");
		this.tools = join(this.install, "tools/state-lock");
		for (const d of [this.root, this.fx, this.bin, this.tools])
			mkdirSync(d, { recursive: true });
		for (const sub of ["lsblk", "findmnt", "findmnt-T"])
			mkdirSync(join(this.fx, sub), { recursive: true });
		writeFileSync(join(this.state, "calls"), "");
		writeFileSync(join(this.state, "mounts"), "");
		writeFileSync(join(this.fx, "active"), "");
		for (const name of opts.commands ?? STUBBED)
			symlinkSync(opts.stub ?? STUB, join(this.bin, name));
		// the scripts call `bash other.sh`: the same bash as the one the test runs them with (review 11, I3)
		symlinkSync(TEST_BASH, join(this.bin, "bash"));
		// the real install/ files the scripts read, copied next to the scripts as in a release
		for (const f of ["lib.sh", "state-lock", "units", "bin"])
			cpSync(join(REPO, "install", f), join(this.install, f), {
				recursive: true,
			});
		for (const f of [
			"common.sh",
			"manifest.sh",
			"copy.sh",
			"prepare-usb.sh",
			"convert.sh",
			"wire-root.sh",
			"rollback.sh",
			"readable-root.sh",
		]) {
			const src = join(REPO, "install/tools/state-lock", f);
			if (existsSync(src)) cpSync(src, join(this.tools, f));
		}
		if (!opts.realReadableRoot) {
			// the lockout check is its own test: here it answers from fx/lockout-problems
			writeFileSync(
				join(this.tools, "readable-root.sh"),
				'#!/bin/bash\n[ "$1" = check ] || exit 0\nif [ -s "$STUB_STATE/fx/lockout-problems" ]; then cat "$STUB_STATE/fx/lockout-problems" >&2; exit 1; fi\nexit 0\n',
			);
		}
		if (!opts.realList) {
			writeFileSync(join(this.install, "state-lock/binds.list"), BIND_LIST);
			writeFileSync(join(this.install, "state-lock/units.list"), UNITS_LIST);
		}
		// a host: state, the node of neo-unlock, the root's own files
		this.put("var/lib/neo/neo.db", "database\n");
		this.put("var/lib/neo/sub/file.txt", "file\n");
		this.put("home/user/note.txt", "note\n");
		this.put("etc/neo/neo.env", "NEO_LOGIN_USER=user\nNEO_FEATURES=home\n");
		this.put("var/log/syslog", "log\n");
		// the opener's cryptsetup on the NUC's root (the lockout check looks for it, final review M2)
		this.put("usr/sbin/cryptsetup", "#!/bin/sh\n");
		chmodSync(join(this.root, "usr/sbin/cryptsetup"), 0o755);
		// neo's CLI (statelock/cli-main.js <command>): conversion-check answers from fx/conversion-check-*, conversion-exempt from
		// fx/conversion-exempt (its output) and fx/conversion-exempt-rc
		this.put(
			"opt/neo/node/bin/node",
			[
				"#!/bin/bash",
				'echo "node $2" >>"$STUB_STATE/calls.node"',
				'if [ "$2" = conversion-exempt ]; then',
				'  [ ! -f "$STUB_STATE/fx/conversion-exempt" ] || cat "$STUB_STATE/fx/conversion-exempt"',
				'  exit "$(cat "$STUB_STATE/fx/conversion-exempt-rc" 2>/dev/null || echo 0)"',
				"fi",
				'[ -s "$STUB_STATE/fx/conversion-check-msg" ] && cat "$STUB_STATE/fx/conversion-check-msg" >&2',
				'exit "$(cat "$STUB_STATE/fx/conversion-check-rc" 2>/dev/null || echo 0)"',
				"",
			].join("\n"),
		);
		chmodSync(join(this.root, "opt/neo/node/bin/node"), 0o755);
		mkdirSync(join(this.root, "opt/neo/current/app/dist/statelock"), {
			recursive: true,
		});
		mkdirSync(join(this.root, "dev/mapper"), { recursive: true });
		this.setUsbDisk("/dev/sdb");
		this.set("lsblk/sda.TYPE", "disk");
		// the disk of the host: GPT, 500 GB, the root (sda2) the last partition (what phase 1 checks; the visit sets the same)
		this.set("lsblk/sda.PTTYPE", "gpt");
		this.set("lsblk/sda.SIZE", "500107862016");
		this.set(
			"lsblk-parts/sda",
			[
				"sda disk 500107862016",
				"sda1 part 2048 536870912",
				"sda2 part 1052672 499567845376",
				"",
			].join("\n"),
		);
		this.set("lsblk/sda2.TYPE", "part");
		this.set("lsblk/sda2.PKNAME", "sda");
		this.set("findmnt/SOURCE_", "/dev/sda2");
		this.set("findmnt/UUID_", "1111-root-uuid");
		this.set("lsblk/sda2.PARTUUID", "aaaaaaaa-0000-0000-0000-000000000002");
	}

	/** A USB disk as lsblk shows it. */
	setUsbDisk(dev: string, extra: Record<string, string> = {}) {
		const b = dev.split("/").pop() as string;
		this.set(`lsblk/${b}.TYPE`, "disk");
		this.set(`lsblk/${b}.TRAN`, "usb");
		this.set(`lsblk/${b}.SERIAL`, "USB-SERIAL-1");
		this.set(`lsblk/${b}.MODEL`, "Portable SSD");
		this.set(`lsblk/${b}.SIZE`, String(2 * 1024 ** 3));
		// a blank disk: not LUKS until prepare-usb.sh formats it (the stand-in's luksFormat makes it one)
		this.set(`cryptsetup-isluks-rc-${b}`, "1");
		for (const [k, v] of Object.entries(extra)) this.set(`lsblk/${b}.${k}`, v);
	}

	put(rel: string, content: string) {
		mkdirSync(dirname(join(this.root, rel)), { recursive: true });
		writeFileSync(join(this.root, rel), content);
	}

	set(rel: string, content: string) {
		mkdirSync(dirname(join(this.fx, rel)), { recursive: true });
		writeFileSync(
			join(this.fx, rel),
			content.endsWith("\n") || content === "" ? content : `${content}\n`,
		);
	}

	calls(): string[] {
		return readFileSync(join(this.state, "calls"), "utf8")
			.split("\n")
			.filter(Boolean);
	}

	callsOf(name: string): string[] {
		return this.calls().filter((c) => c === name || c.startsWith(`${name} `));
	}

	stdinCalls(): string[] {
		const p = join(this.state, "calls.stdin");
		return existsSync(p)
			? readFileSync(p, "utf8").split("\n").filter(Boolean)
			: [];
	}

	rsyncCalls(): string[] {
		const p = join(this.state, "calls.rsync");
		return existsSync(p)
			? readFileSync(p, "utf8").split("\n").filter(Boolean)
			: [];
	}

	read(rel: string): string {
		return readFileSync(join(this.root, rel), "utf8");
	}

	exists(rel: string): boolean {
		return existsSync(join(this.root, rel));
	}

	/** Runs one of the scripts. `stdin` lines are what the operator types, in order. */
	run(
		script: string,
		args: string[],
		stdin: string[] = [],
		env: Record<string, string> = {},
	): RunResult {
		const r = spawnSync(TEST_BASH, [join(this.tools, script), ...args], {
			encoding: "utf8",
			input: stdin.length > 0 ? `${stdin.join("\n")}\n` : "",
			env: {
				PATH: `${this.bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
				HOME: this.base,
				NEO_CONV_TESTING: "1",
				NEO_CONV_ROOT: this.root,
				NEO_CONV_POLL_SECONDS: "1",
				NEO_CONV_VM_WAIT_SECONDS: "1",
				STUB_STATE: this.state,
				...env,
			},
		});
		return { status: r.status, stdout: r.stdout, stderr: r.stderr };
	}

	forbidden(): string[] {
		return this.calls().filter((c) => c.startsWith("FORBIDDEN"));
	}

	cleanup() {
		rmSync(this.base, { recursive: true, force: true });
	}
}
