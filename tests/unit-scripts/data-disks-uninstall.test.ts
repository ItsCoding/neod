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
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// `data_disks_remove` of install/lib.sh, as uninstall.sh calls it: it takes the mounts of the data disks off the host and never
// touches what is on a disk. systemctl, unshare, mount and chattr are stand-ins; a "mounted disk" is a folder with files in it, a
// mark beside it and a line in a mount table of the test.

const INSTALL = join(import.meta.dirname, "../../install");
const UUID = "0f0e0d0c-1111-2222-3333-444455556666";
const DROP_IN = `dev-disk-by\\x2duuid-${UUID.replaceAll("-", "\\x2d")}.device.d`;

let base = "";
let units = "";
let disks = "";
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-uninstall-disks-"));
	units = join(base, "units");
	disks = join(base, "disks");
	mkdirSync(units);
	mkdirSync(disks);
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

const unit = (slot: string, marker = "# written by neo-helper") =>
	writeFileSync(
		join(units, `srv-disks-${slot}.mount`),
		`${marker}\n[Mount]\nWhat=/dev/disk/by-uuid/${UUID}\nWhere=${disks}/${slot}\n`,
	);

const dropIn = () => {
	mkdirSync(join(units, DROP_IN));
	writeFileSync(
		join(units, DROP_IN, "50-neo-timeout.conf"),
		"# written by neo-helper\n",
	);
};

const VOLUME = "aaaaaaaa-1111-4222-8333-444455556666";
const OPEN = "neo-data-disk-open@disk1.service";

/** The units of an encrypted disk, and its volume open on a partition that is there (or was pulled out). */
const encrypted = (over: { volume?: string; pulled?: boolean } = {}) => {
	writeFileSync(
		join(units, "srv-disks-disk1.mount"),
		`# written by neo-helper\n# file system ${UUID}\n# encrypted volume ${VOLUME}\n[Unit]\nRequires=${OPEN}\n[Mount]\nWhat=/dev/mapper/neo-disk1\nWhere=${disks}/disk1\n`,
	);
	writeFileSync(join(units, OPEN), "# written by neo-helper\n");
	for (const name of [
		"dev-mapper-neo\\x2ddisk1.device.d",
		`dev-disk-by\\x2duuid-${VOLUME.replaceAll("-", "\\x2d")}.device.d`,
	]) {
		mkdirSync(join(units, name));
		writeFileSync(
			join(units, name, "50-neo-timeout.conf"),
			"# written by neo-helper\n",
		);
	}
	const id = (over.volume ?? VOLUME).replaceAll("-", "");
	writeFileSync(join(base, "volume-open"), `CRYPT-LUKS2-${id}-neo-disk1\n`);
	if (over.pulled) writeFileSync(join(base, "volume-pulled"), "");
};

/** A slot folder with a disk on it: its files, and whether it can be unmounted. */
const mounted = (slot: string, busy = false) => {
	mkdirSync(join(disks, slot, "neod"), { recursive: true });
	writeFileSync(join(disks, slot, ".neod-disk"), "{}");
	writeFileSync(join(disks, slot, "neod", "kept.txt"), "kept");
	writeFileSync(join(base, `mounted-${slot}`), busy ? "busy" : "");
};

const stub = (name: string, body: string) => {
	mkdirSync(join(base, "bin"), { recursive: true });
	writeFileSync(join(base, "bin", name), `#!/bin/sh\n${body}\n`);
	chmodSync(join(base, "bin", name), 0o755);
};

function remove(
	over: {
		table?: string;
		drives?: string;
		also?: string[];
		under?: string[];
		/** Device numbers the kernel has. */
		devices?: string[];
	} = {},
) {
	const sys = join(base, "sys-dev-block");
	rmSync(sys, { recursive: true, force: true });
	mkdirSync(sys);
	for (const device of over.devices ?? ["8:17", "8:33"])
		mkdirSync(join(sys, device));
	if (existsSync(join(base, "volume-open"))) {
		mkdirSync(join(sys, "254:1", "dm"), { recursive: true });
		mkdirSync(join(sys, "254:1", "slaves", "sdb1"), { recursive: true });
		writeFileSync(
			join(sys, "254:1", "dm", "uuid"),
			readFileSync(join(base, "volume-open")),
		);
		if (!existsSync(join(base, "volume-pulled")))
			writeFileSync(join(sys, "254:1", "slaves", "sdb1", "dev"), "8:17\n");
	}
	stub(
		"cryptsetup",
		`echo "$*" >> ${base}/cryptsetup; [ ! -e ${base}/volume-held ] && rm ${base}/volume-open`,
	);
	const under = join(base, "under-mounted");
	writeFileSync(under, (over.under ?? []).map((line) => `${line}\n`).join(""));
	// The "bind" of the folders script is a link to the slot root; its flags are only recorded.
	stub("mount", 'rmdir "$4"; ln -s "$3" "$4"');
	stub("umount", 'rm "$1"; mkdir "$1"');
	// The device of the disk the units name, unless a test takes it away.
	stub(
		"stat",
		`case "$*" in *by-uuid/${UUID}*) [ ! -e ${base}/disk-gone ] && echo 8:17 ;; *mapper/neo-disk1*) [ -e ${base}/volume-open ] && echo 254:1 ;; *) exit 1 ;; esac`,
	);
	stub("chattr", `printf '%s %s\\n' "$1" "\${3##*/}" >> ${base}/chattr`);
	const table = join(base, "mountinfo");
	const also = join(base, "also-mounted");
	writeFileSync(also, (over.also ?? []).map((line) => `${line}\n`).join(""));
	// The mount table as the marks say it is now.
	const write = `cat ${under} > ${table}; for mark in ${base}/mounted-*; do [ -f "$mark" ] && echo "40 1 $([ -e ${base}/volume-open ] && echo 254:1 || echo 8:17) / ${disks}/\${mark##*/mounted-} rw - ext4 /dev/sdb1 rw" >> ${table}; done; cat ${also} >> ${table}`;
	const script = [
		"set -euo pipefail",
		`export PATH=${base}/bin:$PATH NEO_MOUNTINFO=${over.table ?? table} NEO_SYS_DEV_BLOCK=${sys}`,
		`. ${INSTALL}/lib.sh`,
		`log() { printf '%s\\n' "$*" >> ${base}/log; }`,
		// What uninstall unmounts itself: the top goes, a disk mounted by its mark last.
		`umount() {
			printf '%s\\n' "$*" >> ${base}/umount
			slot="\${@: -1}"; slot="\${slot##*/}"
			if [ -f ${base}/mounted-$slot ]; then rm ${base}/mounted-$slot; else sed -i '$d' ${base}/under-mounted; fi
			${write}
		}`,
		// A stop unmounts unless the disk is busy: the files leave the folder, as with a real unmount, but are kept aside.
		`systemctl() {
			printf '%s\\n' "$*" >> ${base}/systemctl
			if [ "$1" = list-units ]; then printf '%s' "${over.drives ?? ""}"; fi
			if [ "$1 \${2:-}" = "stop ${OPEN}" ]; then
				[ -e ${base}/volume-held ] || [ -e ${base}/unit-idle ] || rm -f ${base}/volume-open
				return 0
			fi
			if [ "$1" = stop ]; then
				slot="\${2#srv-disks-}"; slot="\${slot%.mount}"
				if [ -f ${base}/mounted-$slot ] && [ "$(cat ${base}/mounted-$slot)" != busy ]; then
					rm ${base}/mounted-$slot
					mv ${disks}/$slot ${base}/unmounted-$slot
					mkdir ${disks}/$slot
					${write}
				elif [ -f ${base}/mounted-$slot ]; then
					return 1
				fi
			fi
		}`,
		// The namespace is not made: what comes after "--" runs as it is.
		'unshare() { while [ "$1" != -- ]; do shift; done; shift; "$@"; }',
		write,
		`data_disks_remove ${disks} ${units}`,
	].join("\n");
	const r = spawnSync(TEST_BASH, ["-c", script], {
		encoding: "utf8",
		env: { PATH: process.env.PATH, TMPDIR: base },
	});
	const lines = (name: string) =>
		existsSync(join(base, name))
			? readFileSync(join(base, name), "utf8").split("\n").filter(Boolean)
			: [];
	return {
		status: r.status,
		stderr: r.stderr,
		log: lines("log").join("\n"),
		systemctl: lines("systemctl").filter((l) => !l.startsWith("list-units")),
		chattr: lines("chattr"),
		umount: lines("umount"),
		cryptsetup: lines("cryptsetup"),
	};
}

describe("uninstall and an encrypted data disk", () => {
	test("unmounts, closes, removes its units, and says that the keys stay", () => {
		encrypted();
		mounted("disk1");
		const r = remove();
		expect(r.stderr).toBe("");
		expect(r.status).toBe(0);
		expect(r.systemctl).toEqual([
			"stop srv-disks-disk1.mount",
			`stop ${OPEN}`,
			"disable --quiet srv-disks-disk1.mount",
			"daemon-reload",
		]);
		expect(readdirSync(units)).toEqual([]);
		expect(existsSync(join(base, "volume-open"))).toBe(false);
		expect(r.log).toMatch(
			/keys stay in \/etc\/neo\/disk-keys until you remove them/,
		);
		expect(
			readFileSync(join(base, "unmounted-disk1", "neod", "kept.txt"), "utf8"),
		).toBe("kept");
	});

	test("closes one that its unit did not open", () => {
		encrypted();
		mounted("disk1");
		writeFileSync(join(base, "unit-idle"), "");
		expect(remove().cryptsetup).toEqual(["close -- neo-disk1"]);
		expect(readdirSync(units)).toEqual([]);
	});

	test("leaves its units while it is open and in use", () => {
		encrypted();
		mounted("disk1");
		writeFileSync(join(base, "volume-held"), "");
		const r = remove();
		expect(r.status).toBe(0);
		expect(r.log).toMatch(/is still open/);
		expect(readdirSync(units)).toHaveLength(4);
	});

	test("clears the mount and the volume of a disk that was pulled out", () => {
		encrypted({ pulled: true });
		mounted("disk1");
		const r = remove();
		expect(r.umount).toEqual([`-l -- ${disks}/disk1`]);
		expect(existsSync(join(base, "volume-open"))).toBe(false);
		expect(readdirSync(units)).toEqual([]);
	});

	test("never closes another volume that has its name", () => {
		encrypted({ volume: "bbbbbbbb-1111-4222-8333-444455556666" });
		mkdirSync(join(disks, "disk1"));
		const r = remove();
		expect(r.systemctl).toEqual([]);
		expect(r.cryptsetup).toEqual([]);
		expect(readdirSync(units)).toHaveLength(4);
		expect(r.log).toMatch(/something else is open as \/dev\/mapper\/neo-disk1/);
	});
});

describe("removing /etc/neo with --purge-data", () => {
	const purge = () => {
		stub("chown", "exit 0");
		const etc = join(base, "etc-neo");
		const r = spawnSync(
			TEST_BASH,
			[
				"-c",
				`set -euo pipefail; . ${INSTALL}/lib.sh; log() { echo "$*"; }; neo_etc_remove ${etc}`,
			],
			{
				encoding: "utf8",
				env: { PATH: `${join(base, "bin")}:${process.env.PATH}` },
			},
		);
		expect(r.stderr).toBe("");
		expect(r.status).toBe(0);
		return { etc, said: r.stdout };
	};

	test("leaves the keys of encrypted data disks, and says so", () => {
		mkdirSync(join(base, "etc-neo", "disk-keys"), { recursive: true });
		mkdirSync(join(base, "etc-neo", "ssh"));
		writeFileSync(join(base, "etc-neo", "neo.env"), "x");
		writeFileSync(join(base, "etc-neo", "disk-keys", "disk1.key"), "x");
		const { etc, said } = purge();
		expect(readdirSync(etc)).toEqual(["disk-keys"]);
		expect(readdirSync(join(etc, "disk-keys"))).toEqual(["disk1.key"]);
		expect(said).toMatch(/the keys of your encrypted data disks/);
	});

	test("removes it whole where there are none", () => {
		// the folders are there from the first key on, also when none is left
		mkdirSync(join(base, "etc-neo", "disk-keys", "recovery"), {
			recursive: true,
		});
		mkdirSync(join(base, "etc-neo", "disk-keys", "old"));
		writeFileSync(join(base, "etc-neo", "neo.env"), "x");
		expect(existsSync(purge().etc)).toBe(false);
	});

	test("keeps a key that is only among the old ones", () => {
		const old = join(base, "etc-neo", "disk-keys", "old");
		mkdirSync(old, { recursive: true });
		writeFileSync(join(old, "disk1-1000.key"), "x");
		const { etc } = purge();
		expect(readdirSync(join(etc, "disk-keys", "old"))).toEqual([
			"disk1-1000.key",
		]);
	});
});

describe("uninstall and data disks", () => {
	test("unmounts, then removes the unit, the drop-in and the empty slot folder, and nothing on the disk", () => {
		unit("disk1");
		dropIn();
		mounted("disk1");
		const r = remove();
		expect(r.stderr).toBe("");
		expect(r.status).toBe(0);
		expect(r.systemctl).toEqual([
			"stop srv-disks-disk1.mount",
			"disable --quiet srv-disks-disk1.mount",
			"daemon-reload",
		]);
		expect(r.chattr).toEqual(["-i disk1"]);
		expect(readdirSync(units)).toEqual([]);
		expect(existsSync(disks)).toBe(false);
		expect(
			readFileSync(join(base, "unmounted-disk1", "neod", "kept.txt"), "utf8"),
		).toBe("kept");
		expect(existsSync(join(base, "unmounted-disk1", ".neod-disk"))).toBe(true);
		expect(r.log).toMatch(/files on the disks stay/);
	});

	test("leaves a disk that cannot be unmounted, with its unit, and says how to finish", () => {
		unit("disk1");
		dropIn();
		mounted("disk1", true);
		const r = remove();
		expect(r.status).toBe(0);
		expect(r.systemctl).toEqual(["stop srv-disks-disk1.mount"]);
		expect(r.umount).toEqual([]);
		expect(r.chattr).toEqual([]);
		expect(readdirSync(units).sort()).toEqual(
			[DROP_IN, "srv-disks-disk1.mount"].sort(),
		);
		expect(readFileSync(join(disks, "disk1", "neod", "kept.txt"), "utf8")).toBe(
			"kept",
		);
		expect(r.log).toMatch(/still mounted/);
		// Each step only after the one before it worked, the drop-in among them.
		expect(r.log).toContain(
			`systemctl disable --now srv-disks-disk1.mount && rm '${units}/srv-disks-disk1.mount' '${units}/${DROP_IN}/50-neo-timeout.conf' && rmdir --ignore-fail-on-non-empty '${units}/${DROP_IN}' && systemctl daemon-reload && chattr -i '${disks}/disk1' && rmdir '${disks}/disk1'`,
		);
	});

	test("takes a disk whose state cannot be read for mounted", () => {
		unit("disk1");
		dropIn();
		mkdirSync(join(disks, "disk1"));
		const r = remove({ table: join(base, "no-such-table") });
		expect(r.status).toBe(0);
		expect(readdirSync(units).sort()).toEqual(
			[DROP_IN, "srv-disks-disk1.mount"].sort(),
		);
		expect(r.chattr).toEqual([]);
		expect(r.log).toMatch(/something else is mounted/);
	});

	test("says that a drive that is still being worked on finishes by itself", () => {
		const r = remove({
			drives: "neo-drive-abc-1.service loaded active running x",
		});
		expect(r.status).toBe(0);
		expect(r.log).toMatch(/a drive is still being worked on/);
	});

	test("never removes a folder that holds something, and leaves a unit that is not neod's", () => {
		unit("disk2", "[Unit]");
		mkdirSync(join(disks, "disk2"));
		mkdirSync(join(disks, "disk3"));
		writeFileSync(join(disks, "disk3", "stray.txt"), "mine");
		const r = remove();
		expect(r.status).toBe(0);
		expect(existsSync(join(units, "srv-disks-disk2.mount"))).toBe(true);
		expect(existsSync(join(disks, "disk2"))).toBe(true);
		expect(readFileSync(join(disks, "disk3", "stray.txt"), "utf8")).toBe(
			"mine",
		);
		expect(r.log).toMatch(/disk3 is not empty/);
		expect(r.systemctl).toEqual([]);
	});

	test("leaves a unit that is a link", () => {
		const elsewhere = join(base, "unit-elsewhere");
		writeFileSync(elsewhere, "# written by neo-helper\n");
		symlinkSync(elsewhere, join(units, "srv-disks-disk1.mount"));
		const r = remove();
		expect(r.status).toBe(0);
		expect(r.systemctl).toEqual([]);
		expect(existsSync(join(units, "srv-disks-disk1.mount"))).toBe(true);
		expect(existsSync(elsewhere)).toBe(true);
	});

	const over = (at: string, device = "0:44") =>
		`41 40 ${device} / ${at} rw - tmpfs mine rw`;

	test.each([
		["another disk lies over it", () => [over(`${disks}/disk1`, "8:33")], true],
		[
			"something is mounted over the disk",
			() => [over(`${disks}/disk1`)],
			true,
		],
		[
			"something is mounted inside the disk",
			() => [over(`${disks}/disk1/sub`)],
			true,
		],
		[
			"something else is mounted where the disk would be",
			() => [over(`${disks}/disk1`, "8:33")],
			false,
		],
	])("stops nothing when %s", (_, also, disk) => {
		unit("disk1");
		dropIn();
		if (disk) mounted("disk1");
		else mkdirSync(join(disks, "disk1"));
		const r = remove({ also: also() });
		expect(r.status).toBe(0);
		expect(r.systemctl).toEqual([]);
		expect(r.chattr).toEqual([]);
		expect(readdirSync(units).sort()).toEqual(
			[DROP_IN, "srv-disks-disk1.mount"].sort(),
		);
		expect(r.log).toContain(`something else is mounted at ${disks}/disk1`);
		expect(r.log).toContain(`findmnt -R '${disks}/disk1'`);
		expect(r.log).toContain("Unmount it, then: systemctl disable");
		expect(r.umount).toEqual([]);
	});

	test("takes the disk off what lies under it, and leaves that", () => {
		unit("disk1");
		dropIn();
		mounted("disk1");
		const r = remove({ under: [over(`${disks}/disk1`)] });
		expect(r.status).toBe(0);
		expect(r.umount).toEqual([`-- ${disks}/disk1`]);
		// A stop of the unit would go on to what is under the disk.
		expect(r.systemctl).toEqual([]);
		expect(readdirSync(units)).toContain("srv-disks-disk1.mount");
		expect(r.log).toMatch(/something else is mounted/);
	});

	test("lets go of the mount of a disk the host no longer has", () => {
		unit("disk1");
		dropIn();
		mounted("disk1");
		writeFileSync(join(base, "disk-gone"), "");
		const r = remove({ devices: [] });
		expect(r.status).toBe(0);
		expect(r.umount).toEqual([`-l -- ${disks}/disk1`]);
		expect(readdirSync(units)).toEqual([]);
		expect(r.log).toMatch(/files on the disks stay/);
	});

	test("lets go of one gone disk after the other", () => {
		unit("disk1");
		dropIn();
		mounted("disk1");
		writeFileSync(join(base, "disk-gone"), "");
		const r = remove({
			devices: [],
			under: [over(`${disks}/disk1`, "8:98")],
		});
		expect(r.umount).toEqual([`-l -- ${disks}/disk1`, `-l -- ${disks}/disk1`]);
		expect(readdirSync(units)).toEqual([]);
	});

	test("leaves a mount whose disk it cannot see", () => {
		unit("disk1");
		dropIn();
		mounted("disk1");
		writeFileSync(join(base, "disk-gone"), "");
		const r = remove();
		expect(r.status).toBe(0);
		expect(r.systemctl).toEqual([]);
		expect(readdirSync(units)).toContain("srv-disks-disk1.mount");
		expect(r.log).toMatch(/something else is mounted/);
	});

	test("removes an empty slot folder that has no unit, and follows no link", () => {
		mkdirSync(join(disks, "disk4"));
		const elsewhere = join(base, "elsewhere");
		mkdirSync(elsewhere);
		symlinkSync(elsewhere, join(disks, "disk5"));
		const r = remove();
		expect(r.status).toBe(0);
		expect(existsSync(join(disks, "disk4"))).toBe(false);
		expect(existsSync(elsewhere)).toBe(true);
		expect(r.chattr).toEqual(["-i disk4"]);
	});

	test("does nothing on a host that never had a data disk", () => {
		rmSync(disks, { recursive: true });
		const r = remove();
		expect(r.status).toBe(0);
		expect(r.systemctl).toEqual([]);
		expect(r.log).toBe("");
	});

	test("uninstall.sh calls it after the helper is gone, so nothing mounts a disk again", () => {
		const script = readFileSync(join(INSTALL, "uninstall.sh"), "utf8");
		const call = script.indexOf(
			'data_disks_remove /srv/disks "$NEO_SYSTEMD_DIR"',
		);
		expect(call).toBeGreaterThan(
			script.indexOf("stopping and removing neo-helper"),
		);
	});
});

describe("uninstall with Docker's images on a data disk", () => {
	const NAMES = ["docker.service", "docker.socket", "containerd.service"];
	const moved = (marker = "# written by neo-helper") => {
		writeFileSync(
			join(units, "neo-docker-store.service"),
			`${marker}\n[Service]\nExecStart=/usr/local/lib/neo/docker/neo-docker-store.sh up disk2 /dev/disk/by-uuid/${UUID}\n`,
		);
		for (const name of NAMES) {
			mkdirSync(join(units, `${name}.d`));
			writeFileSync(join(units, `${name}.d`, "60-neo-docker-store.conf"), "");
		}
		writeFileSync(join(units, "docker.service.d", "owner.conf"), "[Service]\n");
	};
	const run = (stop = "return 0") => {
		const r = spawnSync(
			TEST_BASH,
			[
				"-c",
				[
					"set -euo pipefail",
					`. ${INSTALL}/lib.sh`,
					"log() { printf '%s\\n' \"$*\"; }",
					`systemctl() { printf '%s\\n' "$*" >> ${base}/systemctl; if [ "$1" = stop ]; then ${stop}; fi; }`,
					`docker_store_remove ${disks} ${units}`,
				].join("\n"),
			],
			{ encoding: "utf8", env: { PATH: process.env.PATH } },
		);
		return { status: r.status, stdout: r.stdout, stderr: r.stderr };
	};
	test("Docker is stopped, the units go, the images stay and the place is said", () => {
		moved();
		mkdirSync(join(disks, "disk2/neod/docker/containerd"), { recursive: true });
		const r = run();
		expect(r.stderr).toBe("");
		expect(r.status).toBe(0);
		expect(r.stdout).toContain(`${disks}/disk2/neod/docker/containerd`);
		expect(readFileSync(join(base, "systemctl"), "utf8")).toBe(
			"stop docker.socket docker.service containerd.service neo-docker-store.service\ndaemon-reload\n",
		);
		// a drop-in of the owner's stays
		expect(readdirSync(units)).toEqual(["docker.service.d"]);
		expect(readdirSync(join(units, "docker.service.d"))).toEqual([
			"owner.conf",
		]);
		expect(existsSync(join(disks, "disk2/neod/docker/containerd"))).toBe(true);
	});
	test("while Docker does not stop, and for a unit that is not neod's, nothing is removed", () => {
		moved();
		expect(run("return 1").stdout).toMatch(/could not be stopped/);
		expect(readdirSync(units)).toHaveLength(4);
		rmSync(units, { recursive: true });
		mkdirSync(units);
		moved("# mine");
		expect(run().stdout).toBe("");
		expect(readdirSync(units)).toHaveLength(4);
	});
	test("without a move nothing is said or stopped", () => {
		expect(run()).toEqual({ status: 0, stdout: "", stderr: "" });
		expect(existsSync(join(base, "systemctl"))).toBe(false);
	});
});
