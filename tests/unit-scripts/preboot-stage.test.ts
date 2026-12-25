import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash.js";

// install/stages/80-preboot.sh on a fake root: the tools and the hook are installed everywhere, the encrypted-host part only with
// /etc/neo/preboot.conf, and a plain host's initramfs is not touched (the hook is dormant, dropbear-initramfs is not installed).

const INSTALL = join(process.cwd(), "install");
let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const PRELUDE = `
set -euo pipefail
HERE="$NEO_TEST_INSTALL"
NEO_SYSTEMD_DIR=/etc/systemd/system
log() { echo "log: $*"; }
warn() { echo "warn: $*"; }
systemctl() {
	if [ "$1" = is-enabled ]; then grep -qx "\${!#}" "$LOG.enabled" 2>/dev/null; return; fi
	if [ "$1" = enable ]; then printf '%s\\n' "\${@:2}" >>"$LOG.enabled"; fi
	echo "systemctl $*" >>"$LOG"
}
apt-get() { echo "apt-get $*" >>"$LOG"; return "\${APT_RC:-0}"; }
dpkg-query() { if [ "\${HAVE_DROPBEAR:-0}" = 1 ]; then printf 'install ok installed'; else return 1; fi; }
install() {
	local d=0 mode=0755 args=()
	while [ $# -gt 0 ]; do
		case "$1" in
		-d) d=1; shift ;;
		-m) mode="$2"; shift 2 ;;
		-o | -g) shift 2 ;;
		*) args+=("$1"); shift ;;
		esac
	done
	if [ "$d" = 1 ]; then mkdir -p "\${args[@]}"; chmod "$mode" "\${args[@]}"; else cp "\${args[0]}" "\${args[1]}"; chmod "$mode" "\${args[1]}"; fi
}
`;

function stage(
	opts: {
		conf?: boolean;
		haveDropbear?: boolean;
		aptRc?: number;
		again?: boolean;
	} = {},
) {
	if (!dir) throw new Error("setup first");
	const root = join(dir, "root");
	const log = join(dir, "log");
	const script = `${PRELUDE}\n. "$NEO_TEST_INSTALL/stages/80-preboot.sh"\n${opts.again ? `: >"$LOG"\n. "$NEO_TEST_INSTALL/stages/80-preboot.sh"\n` : ""}`;
	const r = spawnSync(TEST_BASH, ["-c", script], {
		encoding: "utf8",
		env: {
			PATH: process.env.PATH,
			NEO_CONV_TESTING: "1",
			NEO_PREBOOT_ROOT: root,
			NEO_TEST_INSTALL: INSTALL,
			LOG: log,
			HAVE_DROPBEAR: opts.haveDropbear ? "1" : "0",
			APT_RC: String(opts.aptRc ?? 0),
		},
	});
	return {
		status: r.status,
		stdout: r.stdout,
		stderr: r.stderr,
		root,
		calls: existsSync(log)
			? readFileSync(log, "utf8").split("\n").filter(Boolean)
			: [],
	};
}

const setup = (conf: boolean) => {
	dir = mkdtempSync(join(tmpdir(), "neo-pb-stage-"));
	mkdirSync(join(dir, "root/etc/neo"), { recursive: true });
	if (conf)
		writeFileSync(join(dir, "root/etc/neo/preboot.conf"), '{ "version": 1 }\n');
};
const mode = (root: string, p: string) => statSync(join(root, p)).mode & 0o777;
const same = (root: string, installed: string, source: string) =>
	readFileSync(join(root, installed), "utf8") ===
	readFileSync(join(INSTALL, source), "utf8");

describe("stage 80 on a host that is not encrypted", () => {
	test("installs the tools, the hook, the boot scripts, the post-update check and the units", () => {
		setup(false);
		const r = stage();
		expect(r.status, r.stderr).toBe(0);
		const { root } = r;
		expect(mode(root, "usr/local/lib/neo/preboot/neo-preboot")).toBe(0o755);
		for (const f of [
			"lib.sh",
			"common.sh",
			"allow-list.txt",
			"inplace-lib.sh",
			"inplace-journal.sh",
		])
			expect(mode(root, `usr/local/lib/neo/preboot/${f}`)).toBe(0o644);
		expect(
			same(
				root,
				"usr/local/lib/neo/preboot/common.sh",
				"tools/state-lock/common.sh",
			),
		).toBe(true);
		// what `neo-preboot ensure-packages` installs from (the system move runs it in the chroot of a new root) is kept next to the tool
		for (const f of [
			"ensure.sh",
			"conf/dropbear.conf",
			"conf/initramfs.conf.d/neo-preboot.conf",
			"post-kernel/zzz-neo-preboot-pin",
		])
			expect(same(root, `usr/local/lib/neo/preboot/${f}`, `preboot/${f}`)).toBe(
				true,
			);
		expect(
			lstatSync(join(root, "usr/local/sbin/neo-preboot")).isSymbolicLink(),
		).toBe(true);
		expect(readlinkSync(join(root, "usr/local/sbin/neo-preboot"))).toBe(
			"/usr/local/lib/neo/preboot/neo-preboot",
		);
		// neo-unlock is what the move tells the owner to run after the move (header-backup, recovery-kit, passwd): a host without the old state lock must get it too
		expect(same(root, "usr/local/sbin/neo-unlock", "bin/neo-unlock")).toBe(
			true,
		);
		expect(mode(root, "usr/local/sbin/neo-unlock")).toBe(0o755);
		expect(mode(root, "etc/initramfs-tools/hooks/neo-preboot")).toBe(0o755);
		expect(
			same(
				root,
				"etc/initramfs-tools/hooks/neo-preboot",
				"preboot/hooks/neo-preboot",
			),
		).toBe(true);
		for (const phase of ["init-premount", "local-top", "init-bottom"]) {
			expect(
				mode(root, `etc/initramfs-tools/scripts/${phase}/neo-preboot`),
			).toBe(0o755);
			expect(
				same(
					root,
					`etc/initramfs-tools/scripts/${phase}/neo-preboot`,
					`preboot/scripts/${phase}/neo-preboot`,
				),
			).toBe(true);
		}
		expect(mode(root, "etc/initramfs/post-update.d/neo-preboot-check")).toBe(
			0o755,
		);
		for (const u of ["service", "path", "timer"])
			expect(mode(root, `etc/systemd/system/neo-preboot-refresh.${u}`)).toBe(
				0o644,
			);
		// the in-place tools: the unlock environment's script is kept for the hook, and the finish service of the /boot split is installed and
		// enabled everywhere (its condition keeps it dormant without the step record)
		expect(mode(root, "usr/local/lib/neo/preboot/inplace-boot.sh")).toBe(0o755);
		expect(
			mode(root, "etc/systemd/system/neo-preboot-inplace-finish.service"),
		).toBe(0o644);
		// the background pass: its script and unit are installed everywhere, the unit is enabled and skipped without resume.key
		expect(mode(root, "usr/local/lib/neo/preboot/reencrypt-run.sh")).toBe(
			0o755,
		);
		expect(mode(root, "etc/systemd/system/neo-preboot-reencrypt.service")).toBe(
			0o644,
		);
		expect(r.calls).toEqual([
			"systemctl daemon-reload",
			"systemctl enable neo-preboot-inplace-finish.service",
			"systemctl enable neo-preboot-reencrypt.service",
		]);
		expect(r.stdout).toContain("this host is not encrypted");
	});

	test("does not install dropbear-initramfs, the image settings or the ssh options (a plain host's images stay as they are)", () => {
		setup(false);
		const r = stage();
		expect(r.calls.some((c) => c.startsWith("apt-get"))).toBe(false);
		expect(existsSync(join(r.root, "etc/initramfs-tools/conf.d"))).toBe(false);
		expect(existsSync(join(r.root, "etc/dropbear"))).toBe(false);
		// only the finish service of the /boot split and the background pass are enabled (both dormant: no step record, no resume.key); the refresh units are not
		expect(r.calls.filter((c) => c.includes("enable"))).toEqual([
			"systemctl enable neo-preboot-inplace-finish.service",
			"systemctl enable neo-preboot-reencrypt.service",
		]);
	});

	test("the installed hook is dormant: it copies nothing", () => {
		setup(false);
		const r = stage();
		const dest = join(dir, "image");
		mkdirSync(dest);
		const h = spawnSync(
			"sh",
			[join(r.root, "etc/initramfs-tools/hooks/neo-preboot")],
			{
				encoding: "utf8",
				env: {
					PATH: process.env.PATH,
					DESTDIR: dest,
					NEO_CONV_TESTING: "1",
					NEO_PREBOOT_ROOT: r.root,
				},
			},
		);
		expect(h.status, h.stderr).toBe(0);
		expect(h.stdout + h.stderr).toBe("");
		expect(spawnSync("ls", ["-A", dest], { encoding: "utf8" }).stdout).toBe("");
	});

	// review m3: enabled only when the unit file was new, a run that stopped between the copy and the enable never enabled it
	test("a unit that was copied and not enabled is enabled by the next run", () => {
		setup(false);
		stage();
		rmSync(join(dir, "log"));
		rmSync(join(dir, "log.enabled"));
		const r = stage();
		expect(r.status, r.stderr).toBe(0);
		expect(r.calls).toEqual([
			"systemctl enable neo-preboot-inplace-finish.service",
			"systemctl enable neo-preboot-reencrypt.service",
		]);
	});

	test("is safe to run again: nothing is installed twice and no daemon-reload is needed", () => {
		setup(false);
		const r = stage({ again: true });
		expect(r.status, r.stderr).toBe(0);
		expect(r.calls).toEqual([]);
	});
});

describe("stage 80 on an encrypted host", () => {
	test("installs dropbear-initramfs once, its options, the lean image setting, and enables the refresh units", () => {
		setup(true);
		const r = stage();
		expect(r.status, r.stderr).toBe(0);
		expect(r.calls.filter((c) => c.startsWith("apt-get")).join("\n")).toContain(
			"install -y -qq --no-install-recommends dropbear-initramfs",
		);
		expect(
			same(
				r.root,
				"etc/dropbear/initramfs/dropbear.conf",
				"preboot/conf/dropbear.conf",
			),
		).toBe(true);
		expect(
			readFileSync(
				join(r.root, "etc/dropbear/initramfs/dropbear.conf"),
				"utf8",
			),
		).toContain('DROPBEAR_OPTIONS="-p 2222 -s -j -k -I 600"');
		expect(
			readFileSync(
				join(r.root, "etc/initramfs-tools/conf.d/neo-preboot.conf"),
				"utf8",
			),
		).toMatch(/^MODULES=dep$/m);
		expect(r.calls).toContain(
			"systemctl enable neo-preboot-refresh.path neo-preboot-refresh.timer",
		);
		expect(r.calls).toContain(
			"systemctl start neo-preboot-refresh.path neo-preboot-refresh.timer",
		);
		expect(r.stdout).toContain("encrypted host");
	});

	test("installs the kernel hook that pins after update-grub, and it sorts after zz-update-grub", () => {
		setup(true);
		const r = stage();
		expect(r.status, r.stderr).toBe(0);
		for (const d of ["postinst.d", "postrm.d"]) {
			const f = `etc/kernel/${d}/zzz-neo-preboot-pin`;
			expect(mode(r.root, f)).toBe(0o755);
			expect(same(r.root, f, "preboot/post-kernel/zzz-neo-preboot-pin")).toBe(
				true,
			);
		}
		// run-parts runs in C-locale order: the pin must come after Debian's update-grub hook
		const names = ["zz-update-grub", "zzz-neo-preboot-pin"];
		expect([...names].sort((a, b) => (a < b ? -1 : 1))).toEqual(names);
	});

	test("a plain host gets no kernel hook", () => {
		setup(false);
		const r = stage();
		expect(existsSync(join(r.root, "etc/kernel"))).toBe(false);
	});

	test("does not install the package again when it is there", () => {
		setup(true);
		const r = stage({ haveDropbear: true });
		expect(r.calls.some((c) => c.startsWith("apt-get"))).toBe(false);
	});

	test("a failed apt run is a warning, not the end of the installer", () => {
		setup(true);
		const r = stage({ aptRc: 100 });
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain(
			"warn: preboot: dropbear-initramfs could not be installed",
		);
	});

	test("never rebuilds an image itself", () => {
		setup(true);
		const r = stage();
		expect(
			r.calls.some(
				(c) =>
					c.includes("update-initramfs") || c.includes("neo-preboot refresh"),
			),
		).toBe(false);
	});
});
