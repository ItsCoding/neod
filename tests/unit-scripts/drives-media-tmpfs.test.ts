import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// /media/neo (where neo-helper mounts removable drives, one folder per drive named after its label) is a small tmpfs, mounted at boot
// by install/units/media-neo.mount: no label-named folder reaches the root disk and none survives a reboot. Stage 63 installs the unit,
// neo-helper starts after it, verify.sh checks the mount. `media_root_is_tmpfs` is cut out of verify.sh and run for real with a fake findmnt.
const INSTALL = join(import.meta.dirname, "..", "..", "install");
const read = (rel: string) => readFileSync(join(INSTALL, rel), "utf8");
const verify = read("verify.sh");

/** The `Key=value` lines of one section of a unit file. */
function section(text: string, name: string): Map<string, string> {
	const out = new Map<string, string>();
	let current = "";
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		const head = /^\[(\w+)\]$/.exec(line);
		if (head) current = head[1] as string;
		else if (current === name && /^[A-Za-z]+=/.test(line))
			out.set(
				line.slice(0, line.indexOf("=")),
				line.slice(line.indexOf("=") + 1),
			);
	}
	return out;
}

describe("install/units/media-neo.mount", () => {
	const unit = read("units/media-neo.mount");
	const mount = section(unit, "Mount");

	test("mounts a tmpfs on /media/neo", () => {
		expect(mount.get("Where")).toBe("/media/neo");
		expect(mount.get("Type")).toBe("tmpfs");
		expect(mount.get("What")).toBe("tmpfs");
	});

	test("is root's, 0755, small, and nothing on it can be run, no device node or set-uid file on it counts", () => {
		const options = (mount.get("Options") ?? "").split(",");
		expect(options).toEqual(
			expect.arrayContaining(["mode=0755", "uid=0", "gid=0"]),
		);
		expect(options).toEqual(
			expect.arrayContaining(["nosuid", "nodev", "noexec"]),
		);
		const size = options.find((o) => o.startsWith("size="));
		expect(size, "a size cap").toBeDefined();
		expect(size).toMatch(/^size=[0-9]+[km]$/i);
	});

	test("is mounted at boot with the local file systems", () => {
		expect(section(unit, "Install").get("WantedBy")).toBe("local-fs.target");
	});
});

describe("neo-helper starts after the tmpfs is mounted, and never starts it", () => {
	const service = section(read("units/neo-helper.service"), "Unit");
	test("neo-helper.service is ordered After= media-neo.mount", () => {
		expect((service.get("After") ?? "").split(/\s+/)).toContain(
			"media-neo.mount",
		);
	});
	test("and does not pull the mount in (no Requires, Wants, BindsTo, Requisite or RequiresMountsFor naming it or /media/neo)", () => {
		// systemd mounts over a non-empty folder: a pull-in would hide a drive that stage 63 left alone, and a failed mount would
		// keep the helper from starting. Only the socket may be required.
		for (const key of [
			"Requires",
			"Wants",
			"BindsTo",
			"Requisite",
			"PartOf",
			"RequiresMountsFor",
			"WantsMountsFor",
		]) {
			const value = service.get(key) ?? "";
			expect(value, key).not.toContain("media-neo");
			expect(value, key).not.toContain("/media/neo");
		}
		expect(service.get("Requires")).toBe("neo-helper.socket");
		expect(read("units/neo-helper.socket")).not.toContain("media-neo");
	});
	test("the mount unit does not name the helper (nothing orders the mount after it)", () => {
		const lines = read("units/media-neo.mount")
			.split("\n")
			.filter((l) => !l.startsWith("#"));
		expect(lines.join("\n")).not.toContain("neo-helper");
	});
});

describe("stage 63", () => {
	const stage = read("stages/63-drives.sh");
	test("installs the mount unit and enables it", () => {
		expect(stage).toContain("drives_unit=media-neo.mount");
		expect(stage).toContain('"$HERE/units/$drives_unit"');
		expect(stage).toContain('systemctl enable --quiet "$drives_unit"');
		expect(stage).toContain('systemctl start "$drives_unit"');
	});

	test("does not make /media/neo on the root disk when the tmpfs is there (no install -d of a mounted folder)", () => {
		expect(stage).toMatch(/if ! mountpoint -q "\$NEO_MEDIA_ROOT"/);
	});

	test("does not start the tmpfs while a drive is mounted below it, and says what really happens (nothing starts it before a reboot)", () => {
		const defer = stage.indexOf('grep -q "^$NEO_MEDIA_ROOT/"');
		const start = stage.indexOf('systemctl start "$drives_unit"');
		expect(defer).toBeGreaterThan(-1);
		expect(start).toBeGreaterThan(defer); // the drive check comes first, the start is its else branch
		expect(stage).toMatch(/elif systemctl start "\$drives_unit"/);
		expect(stage).toContain("nothing starts it before the next boot");
		expect(stage).not.toContain("starts at the next boot");
	});

	test("writes the deferred marker the helper reads, and removes it once the tmpfs is there", () => {
		const helper = readFileSync(
			join(INSTALL, "..", "apps/server/src/helper/drive-ops.ts"),
			"utf8",
		);
		const marker = /DRIVES_TMPFS_DEFERRED_MARKER = "([^"]+)"/.exec(helper)?.[1];
		expect(marker).toBe("/run/neo-media-tmpfs-deferred");
		expect(stage).toContain(`drives_marker=${marker}`);
		expect(stage).toMatch(
			/install -m 0644 -o root -g root \/dev\/null "\$drives_marker"/,
		);
		expect(stage).toMatch(/rm -f "\$drives_marker"/);
	});

	// The block that mounts the tmpfs or defers it, cut out of the stage and run with fakes for the host's tools.
	describe("the deferral marker follows what is true now (RF1-2 m1)", () => {
		const block =
			/^if ! mountpoint -q "\$NEO_MEDIA_ROOT" 2>\/dev\/null; then\n\tif findmnt[\s\S]*?\nfi\n/m.exec(
				stage,
			)?.[0];

		/** Runs the block with a marker left by an earlier run; `drive`: something is mounted below /media/neo, `starts`: the unit starts. */
		function run(opts: {
			drive: boolean;
			starts: boolean;
			old: boolean;
		}): boolean {
			if (!block) throw new Error("the tmpfs block is not in stage 63");
			const dir = mkdtempSync(join(tmpdir(), "neo-stage63-"));
			try {
				const marker = join(dir, "deferred");
				if (opts.old) writeFileSync(marker, "");
				const script = [
					"set -u",
					"NEO_MEDIA_ROOT=/media/neo; drives_unit=media-neo.mount; drives_changed=0",
					`drives_marker=${marker}`,
					"log() { :; }",
					// the stage writes the marker with `install -o root`, which a test cannot do: the last argument is the file
					`install() { touch "\${@: -1}"; }`,
					"mountpoint() { return 1; }",
					opts.drive
						? "findmnt() { printf '/media/neo/usb\\n'; }"
						: "findmnt() { printf '/\\n'; }",
					`systemctl() { return ${opts.starts ? 0 : 1}; }`,
					block,
				].join("\n");
				const r = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
				expect(r.status, r.stderr).toBe(0);
				return existsSync(marker);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}

		test("a failed start of the tmpfs takes an old marker away", () => {
			expect(run({ drive: false, starts: false, old: true })).toBe(false);
		});
		test("a tmpfs that starts takes it away", () => {
			expect(run({ drive: false, starts: true, old: true })).toBe(false);
		});
		test("a drive mounted below is the one case that writes (keeps) it", () => {
			expect(run({ drive: true, starts: true, old: false })).toBe(true);
		});
	});

	// The part that installs the optional programs, cut out of the stage and run with a fake apt-get, a fake /usr/sbin and a fake
	// /sys/firmware/efi: which packages it asks for, on a UEFI host and on a BIOS host, and that a failure only logs.
	describe("the optional programs (the firmware erase of the old system disk needs nvme-cli and, on UEFI, efibootmgr)", () => {
		const from = stage.indexOf('# "<program> <package>"');
		const to = stage.indexOf('if [ "$drives_changed" -eq 0 ]');
		const block = from >= 0 && to > from ? stage.slice(from, to) : undefined;

		function run(opts: {
			efi: boolean;
			present?: string[];
			failing?: string[];
		}): { asked: string[]; logs: string[]; status: number | null } {
			if (!block) throw new Error("the package block is not in stage 63");
			const dir = mkdtempSync(join(tmpdir(), "neo-stage63-pkg-"));
			try {
				mkdirSync(join(dir, "sbin"));
				for (const bin of opts.present ?? [])
					writeFileSync(join(dir, "sbin", bin), "#!/bin/sh\n", { mode: 0o755 });
				if (opts.efi) mkdirSync(join(dir, "efi"));
				const asked = join(dir, "asked");
				const logs = join(dir, "logs");
				const fake = block
					.replaceAll("/usr/sbin/$drives_bin", `${dir}/sbin/$drives_bin`)
					.replaceAll("/sys/firmware/efi", `${dir}/efi`);
				const failing = ` ${(opts.failing ?? []).join(" ")} `;
				const script = [
					"set -u",
					"drives_changed=0",
					`log() { printf '%s\n' "$*" >> ${logs}; }`,
					// the programs are not on the PATH either
					"command() { return 1; }",
					`apt-get() { case " $* " in *" update "*) return 0 ;; esac; local p="\${@: -1}"; printf '%s\n' "$p" >> ${asked}; case "${failing}" in *" $p "*) return 100 ;; esac; return 0; }`,
					fake,
				].join("\n");
				const r = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
				const read = (f: string) =>
					existsSync(f)
						? readFileSync(f, "utf8")
								.split("\n")
								.filter((l) => l !== "")
						: [];
				return { asked: read(asked), logs: read(logs), status: r.status };
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}

		test("a UEFI host with nothing installed asks for all seven packages", () => {
			const r = run({ efi: true });
			expect(r.status).toBe(0);
			expect(r.asked).toEqual([
				"e2fsprogs",
				"fdisk",
				"exfatprogs",
				"dosfstools",
				"nvme-cli",
				"xfsprogs",
				"efibootmgr",
			]);
		});

		test("a BIOS host never asks for efibootmgr (it has no firmware entries)", () => {
			const r = run({ efi: false });
			expect(r.status).toBe(0);
			expect(r.asked).toContain("fdisk");
			expect(r.asked).toContain("nvme-cli");
			expect(r.asked).not.toContain("efibootmgr");
		});

		test("what is there is not installed again", () => {
			const r = run({
				efi: true,
				present: ["mkfs.ext4", "sfdisk", "nvme", "xfs_repair", "efibootmgr"],
			});
			expect(r.asked).toEqual(["exfatprogs", "dosfstools"]);
			const all = run({
				efi: true,
				present: [
					"mkfs.ext4",
					"sfdisk",
					"mkfs.exfat",
					"mkfs.vfat",
					"nvme",
					"xfs_repair",
					"efibootmgr",
				],
			});
			expect(all.asked).toEqual([]);
		});

		test("a package that cannot be installed is logged with its name and the stage goes on with the next", () => {
			const r = run({ efi: true, failing: ["dosfstools"] });
			expect(r.status).toBe(0);
			expect(r.asked).toContain("nvme-cli");
			expect(r.asked).toContain("efibootmgr");
			expect(
				r.logs.some((l) => /dosfstools could not be installed/.test(l)),
			).toBe(true);
		});
	});

	test("the helper unit and the documentation say the same (After= only, plain folder until a reboot)", () => {
		const docs = readFileSync(join(INSTALL, "..", "docs/disk.md"), "utf8");
		expect(docs).toContain("nothing starts it before the next boot");
		expect(docs).toContain("/run/neo-media-tmpfs-deferred");
		expect(docs).not.toContain("the tmpfs waits for the\nnext boot");
	});
});

describe("uninstall.sh", () => {
	test("takes the mount unit away again", () => {
		expect(read("uninstall.sh")).toContain("media-neo.mount");
	});
});

describe("verify.sh", () => {
	function fn(name: string): string {
		const m = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m").exec(
			verify,
		);
		if (!m) throw new Error(`${name} is not in verify.sh`);
		return m[0];
	}
	/** Runs the check with a findmnt that answers `line` (or fails when it is null). */
	function ok(line: string | null): boolean {
		const findmnt =
			line === null
				? "findmnt() { return 1; }"
				: `findmnt() { printf '%s\\n' '${line}'; }`;
		const script = [
			"NEO_MEDIA_ROOT=/media/neo",
			findmnt,
			fn("media_root_is_tmpfs"),
			"media_root_is_tmpfs",
		].join("\n");
		return spawnSync(TEST_BASH, ["-c", script]).status === 0;
	}

	test("passes for a tmpfs with nosuid, nodev and noexec", () => {
		expect(
			ok("tmpfs rw,nosuid,nodev,noexec,relatime,size=1024k,mode=755"),
		).toBe(true);
	});
	test("fails for a plain folder on the root (nothing is mounted there)", () => {
		expect(ok(null)).toBe(false);
	});
	test("fails for another file system", () => {
		expect(ok("ext4 rw,nosuid,nodev,noexec,relatime")).toBe(false);
	});
	test.each(["nosuid", "nodev", "noexec"])("fails without %s", (flag) => {
		const flags = ["nosuid", "nodev", "noexec"].filter((f) => f !== flag);
		expect(ok(`tmpfs rw,${flags.join(",")},relatime,size=1024k`)).toBe(false);
	});
	test("runs it as a check (a FAIL)", () => {
		expect(verify).toMatch(
			/^check "[^"]*tmpfs[^"]*" "[^"]*" media_root_is_tmpfs$/m,
		);
	});
});
