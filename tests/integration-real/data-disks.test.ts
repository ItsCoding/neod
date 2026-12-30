import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sandboxOf } from "../../apps/server/src/helper/docker-store.js";
import {
	DriveList,
	driveLayoutDigest,
} from "../../packages/shared/src/drives.js";
import { helperAs } from "./helper-relay.js";
import {
	container,
	install,
	ok,
	releaseTarball,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";

// Data disks (Disk > Drives) in the real neo-helper, installed by the real installer on the dev target: the root operations under
// the helper's own sandbox, the units systemd makes of them, the installer's folders and the uninstall step. Disks are loop
// devices on files in the container, which count as drives only with the root-owned /etc/neo/drives-allow-loop.
//
// The container is privileged and shares the kernel of the machine it runs on. So this file only ever writes to loop devices it
// made itself, compares the backing file before each of its own destructive steps, and detaches them at the end. The dev target
// has no udev; this file installs and starts one for itself, with every rules file masked except two of its own that look at loop
// devices and nothing else, and takes it away again.
//
// Not provable here: a drive that is pulled out (the kernel keeps a loop device), a start of the host, a card changed while it is
// being erased.

const WORK = `/var/tmp/neo-data-disks-${process.pid}`;
const REMOTE = `${WORK}/release`;
const MNT = `${WORK}/mnt`;
const ROOT = "/srv/disks";
const ALLOW = "/etc/neo/drives-allow-loop";
const UNITS = "/etc/systemd/system";
const NODES_UNIT = "neo-dd-nodes";
const HOLD_UNIT = "neo-dd-hold";
const DOMAINS = ["neo-dd-link", "neo-dd-plain"];
const SLOTS = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `disk${n}`);

// ---- the loop devices of this file ----------------------------------------------------------------------------------------

interface Disk {
	dev: string;
	name: string;
	image: string;
}
const disks: Disk[] = [];

/** A new loop device on a new sparse file (or on the file of a disk made before). */
function loop(label: string, mib: number): Disk {
	const image = `${WORK}/${label}.img`;
	ok(["bash", "-c", `[ -e ${image} ] || truncate -s ${mib}M ${image}`]);
	const dev = ok(["losetup", "-P", "--find", "--show", image]).trim();
	if (!/^\/dev\/loop\d+$/.test(dev)) throw new Error(`losetup gave ${dev}`);
	const disk = { dev, name: dev.slice("/dev/".length), image };
	disks.push(disk);
	ok(["bash", "-c", `echo ${disk.name} >> ${WORK}/loops`]);
	return disk;
}

const backing = (dev: string): string =>
	run(["losetup", "-n", "-O", "BACK-FILE", dev]).out.trim();

/** The device path, only while the loop device still has the file this test made for it. */
function own(disk: Disk): string {
	if (backing(disk.dev) !== disk.image)
		throw new Error(`${disk.dev} is not a disk of this test any more`);
	return disk.dev;
}

function detachLoop(disk: Disk): void {
	if (backing(disk.dev) === disk.image) run(["losetup", "-d", disk.dev]);
}

/**
 * What udev does by itself on a host: here a new partition has no node until this file's keeper made it (no devtmpfs), so the
 * events of the test's own loop device are asked for once more.
 */
function udev(disk: Disk): void {
	// A number that was let go can be somebody else's by now: then nothing is asked for it.
	const file = backing(disk.dev);
	if (file !== "" && file !== disk.image) return;
	sh(
		`for i in $(seq 1 50); do missing=0; for d in /sys/block/${disk.name}/${disk.name}p*; do [ -e "$d/dev" ] || continue; [ -e "/dev/\${d##*/}" ] || missing=1; done; [ $missing = 0 ] && break; sleep 0.2; done
udevadm trigger --action=change /sys/class/block/${disk.name}
for d in /sys/block/${disk.name}/${disk.name}p*; do [ -e "$d/dev" ] && udevadm trigger --action=change "/sys/class/block/\${d##*/}"; done
udevadm settle --timeout=20`,
	);
}

/** Runs `inside` with the disk's file system mounted at this file's own folder. */
function inside(disk: Disk, script: string): string {
	return sh(
		`set -e; mkdir -p ${MNT}; mount ${own(disk)} ${MNT}; trap 'cd /; umount ${MNT}' EXIT; cd ${MNT}; ${script}`,
	);
}

/**
 * Leaves a mounted file system as a drive pulled out leaves it: `script` runs in it, then it is shut down and unmounted.
 * File descriptor 3 may be left open by the script.
 */
function pull(disk: Disk, script: string): void {
	sh(
		`set -e; mkdir -p ${MNT}; mount ${own(disk)} ${MNT}; cd ${MNT}; ${script}; xfs_io -x -c 'shutdown -f' ${MNT}; exec 3>&-; cd /; umount ${MNT}`,
	);
}

type Fs = "ext4" | "xfs";

function makeFs(disk: Disk, fs: Fs, script = "true"): void {
	sh(
		fs === "ext4"
			? `mkfs.ext4 -q -F ${own(disk)}`
			: `mkfs.xfs -q -f ${own(disk)}`,
	);
	inside(disk, script);
	udev(disk);
}

const uuidOf = (device: string): string =>
	ok(["blkid", "-p", "-o", "value", "-s", "UUID", device]).trim();

/** The bytes of the whole disk as they are on it now. */
const bytes = (disk: Disk): string =>
	sh(
		`sync; blockdev --flushbufs ${disk.dev}; sha256sum ${disk.dev} | cut -d' ' -f1`,
	).trim();

const features = (device: string): string =>
	sh(`dumpe2fs -h ${device} 2>/dev/null | grep '^Filesystem features'`);

/** The source of what is on top at a slot; empty when nothing is mounted there. */
const mountedAt = (slot: string): string =>
	run(["findmnt", "-n", "-o", "SOURCE", `${ROOT}/${slot}`])
		.out.trim()
		.split("\n")
		.at(-1) ?? "";

const unitFile = (slot: string): string => `${UNITS}/srv-disks-${slot}.mount`;
const unitName = (slot: string): string => `srv-disks-${slot}.mount`;
const exists = (path: string): boolean =>
	run(["test", "-e", path]).status === 0;

// ---- the helper -----------------------------------------------------------------------------------------------------------

const helper = () => helperAs("neo");
const diskId = () => randomBytes(16).toString("hex");

const drives = async () =>
	DriveList.parse(await helper().call("disk.drives", {})).drives;

/** What the page sends for a drive: its id and the digest of its layout as listed now. */
async function pin(disk: Disk): Promise<{ driveId: string; expect: string }> {
	const found = (await drives()).find((d) => d.path === disk.dev);
	if (!found) throw new Error(`${disk.dev} is not listed`);
	return { driveId: found.id, expect: driveLayoutDigest(found) };
}

const peek = async (disk: Disk, partition: string | null = null) =>
	helper().call("datadisk.peek", { ...(await pin(disk)), partition });

async function attach(
	disk: Disk,
	slot: string,
	over: { diskId?: string; takeOver?: boolean; partition?: string } = {},
) {
	const partition = over.partition ?? disk.dev;
	return helper().call("datadisk.attach", {
		...(await pin(disk)),
		partition,
		uuid: uuidOf(partition),
		slot: slot as never,
		diskId: over.diskId ?? diskId(),
		takeOver: over.takeOver ?? false,
	});
}

const slotArg = (slot: string) => ({ slot: slot as never });
const detach = (slot: string) =>
	helper().call("datadisk.detach", slotArg(slot));

const erase = async (disk: Disk, slot: string, holdsFiles: boolean) =>
	helper().call("datadisk.erase", {
		...(await pin(disk)),
		slot: slot as never,
		holdsFiles,
		label: "",
	});

/** An attach that is refused: the sentence, not one byte of the disk changed, and no unit left. */
async function refusesUnchanged(
	disk: Disk,
	slot: string,
	sentence: RegExp,
): Promise<void> {
	const before = bytes(disk);
	await expect(attach(disk, slot)).rejects.toMatchObject({
		message: expect.stringMatching(sentence),
	});
	expect(bytes(disk)).toBe(before);
	expect(exists(unitFile(slot))).toBe(false);
	expect(mountedAt(slot)).toBe("");
}

// ---- what the dev target must give, and what is put into it ----------------------------------------------------------------

/**
 * Installs packages with no service of theirs started, `/sys` read only and `udevadm` (where there is one) doing nothing, so
 * no script of theirs asks for device events.
 */
function aptGet(packages: string): void {
	const quiet = exists("/usr/bin/udevadm");
	if (quiet) ok(["mount", "--bind", "/usr/bin/true", "/usr/bin/udevadm"]);
	try {
		aptInstall(packages);
	} finally {
		if (quiet) run(["umount", "/usr/bin/udevadm"]);
	}
}

function aptInstall(packages: string): void {
	ok([
		"unshare",
		"--mount",
		"--propagation",
		"private",
		"bash",
		"-c",
		`set -e; mount -o remount,bind,ro /sys
had=0; [ -e /usr/sbin/policy-rc.d ] && had=1
[ $had = 1 ] || { printf '#!/bin/sh\\nexit 101\\n' > /usr/sbin/policy-rc.d; chmod 0755 /usr/sbin/policy-rc.d; }
trap '[ $had = 1 ] || rm -f /usr/sbin/policy-rc.d' EXIT
apt-get update -q
DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends ${packages}`,
	]);
}

/** Only loop devices are looked at; a real disk of the machine matches nothing here. */
const PERSISTENT_STORAGE_RULES = `SUBSYSTEM!="block", GOTO="neod_test_end"
KERNEL!="loop*", GOTO="neod_test_end"
ACTION=="remove", GOTO="neod_test_end"
OPTIONS+="watch"
IMPORT{builtin}="blkid"
ENV{ID_FS_USAGE}=="filesystem|other", ENV{ID_FS_UUID_ENC}=="?*", SYMLINK+="disk/by-uuid/$env{ID_FS_UUID_ENC}"
LABEL="neod_test_end"
`;
const SYSTEMD_RULES = `SUBSYSTEM!="block", GOTO="neod_test_end"
KERNEL!="loop*", GOTO="neod_test_end"
ENV{DEVTYPE}=="disk", TEST!="loop/backing_file", ENV{SYSTEMD_READY}="0"
TAG+="systemd"
LABEL="neod_test_end"
`;

function writeInTarget(path: string, content: string): void {
	const r = spawnSync("docker", ["exec", "-i", container, "tee", path], {
		input: content,
		stdio: ["pipe", "ignore", "pipe"],
		encoding: "utf8",
	});
	if (r.status !== 0) throw new Error(`writing ${path} failed: ${r.stderr}`);
}

/** Makes the nodes of new partitions of this file's loop devices, which udev does not do; runs until it is stopped. */
const NODES_SCRIPT = `while :; do
while read -r name; do
case "$(cat /sys/block/$name/loop/backing_file 2>/dev/null)" in ${WORK}/*) ;; *) continue ;; esac
for d in /sys/block/$name/\${name}p*; do
[ -e "$d/dev" ] || continue
n=\${d##*/}; want=$(cat "$d/dev")
if [ -e "/dev/$n" ] && [ "$(stat -c %Hr:%Lr "/dev/$n")" != "$want" ]; then rm -f "/dev/$n"; fi
if [ ! -e "/dev/$n" ]; then mknod "/dev/$n" b "\${want%:*}" "\${want#*:}" && udevadm trigger --action=change "/sys/class/block/$n"; fi
done
done < ${WORK}/loops
sleep 0.05
done
`;

const state = {
	rootMade: false,
	hadUdev: false,
	hadRunUdev: false,
	hadDevDisk: false,
	maskedTrigger: false,
	/** What of udev ran before this file touched it. */
	udevRan: [] as string[],
	udevRules: [] as string[],
	aptRan: false,
	madeNodes: [] as string[],
	slotDisk: null as Disk | null,
};

const UDEVD = [
	"systemd-udevd-control.socket",
	"systemd-udevd-kernel.socket",
	"systemd-udevd.service",
];

/** Masks every rules file there is, puts the two of this file in place of two of them, and starts udev. */
function startUdevd(): void {
	sh(
		`mkdir -p /etc/udev/rules.d; for dir in /usr/lib/udev/rules.d /usr/local/lib/udev/rules.d /run/udev/rules.d; do for f in $dir/*.rules; do [ -e "$f" ] || continue; n=\${f##*/}; [ -e "/etc/udev/rules.d/$n" ] || [ -L "/etc/udev/rules.d/$n" ] || ln -s /dev/null "/etc/udev/rules.d/$n"; done; done
rm -f /etc/udev/rules.d/60-persistent-storage.rules /etc/udev/rules.d/99-systemd.rules`,
	);
	writeInTarget(
		"/etc/udev/rules.d/60-persistent-storage.rules",
		PERSISTENT_STORAGE_RULES,
	);
	writeInTarget("/etc/udev/rules.d/99-systemd.rules", SYSTEMD_RULES);
	state.udevRules = sh("ls -A /etc/udev/rules.d").trim().split("\n");
	ok(["systemctl", "daemon-reload"]);
	ok(["systemctl", "start", "systemd-udevd.service"]);
	// PID 1 listens for udev's events only when udev ran as it first looked for devices. In a container it may not have, and a
	// reload does not change that: started anew it listens.
	ok(["systemctl", "daemon-reexec"]);
}

/**
 * The installer may add packages whose scripts ask udev for the events of every device, and bring rules of their own. While
 * it runs no udev does, and `udevadm` does nothing; what it brought is masked before udev starts again.
 */
function installWithoutUdev(): ReturnType<typeof install> {
	// The installer's own check refuses a host that lets loop devices pass for drives.
	const allowed = exists(ALLOW);
	run(["rm", "-f", ALLOW]);
	run(["systemctl", "stop", ...UDEVD]);
	ok(["systemctl", "mask", "--runtime", ...UDEVD]);
	ok(["mount", "--bind", "/usr/bin/true", "/usr/bin/udevadm"]);
	try {
		return install(REMOTE);
	} finally {
		run(["umount", "/usr/bin/udevadm"]);
		run(["systemctl", "unmask", "--runtime", ...UDEVD]);
		startUdevd();
		if (allowed) sh(`install -m 0644 -o root -g root /dev/null ${ALLOW}`);
	}
}

function startUdev(): void {
	state.hadRunUdev = exists("/run/udev/data");
	state.hadDevDisk = exists("/dev/disk");
	// An image can bring udev, running: it is put back as it was.
	state.udevRan = UDEVD.filter(
		(unit) => run(["systemctl", "is-active", "--quiet", unit]).status === 0,
	);
	const theirs = sh("ls -A /etc/udev/rules.d 2>/dev/null || true").trim();
	// A rules file of somebody else would run beside this file's two: nothing is started then.
	if (theirs !== "")
		throw new Error(`/etc/udev/rules.d is not empty: ${theirs}`);
	if (!exists(`${UNITS}/systemd-udev-trigger.service`)) {
		ok(["ln", "-s", "/dev/null", `${UNITS}/systemd-udev-trigger.service`]);
		state.maskedTrigger = true;
	}
	ok(["systemctl", "daemon-reload"]);
	state.hadUdev =
		// biome-ignore lint/suspicious/noTemplateCurlyInString: dpkg-query's own format
		run(["dpkg-query", "-W", "-f=${Status}", "udev"]).out ===
		"install ok installed";
	state.aptRan = true;
	aptGet(`${state.hadUdev ? "" : "udev "}btrfs-progs`);
	run(["systemctl", "stop", ...UDEVD]);
	startUdevd();
}

function stopUdev(): void {
	// Nothing was touched when the start gave up before it installed anything.
	if (!state.aptRan) {
		if (state.maskedTrigger)
			run(["rm", "-f", `${UNITS}/systemd-udev-trigger.service`]);
		return;
	}
	run(["umount", "/usr/bin/udevadm"]);
	run(["systemctl", "unmask", "--runtime", ...UDEVD]);
	run(["systemctl", "stop", ...UDEVD]);
	for (const name of state.udevRules)
		run(["rm", "-f", `/etc/udev/rules.d/${name}`]);
	// `dpkg --purge` refuses while something depends on it, and then it stays.
	if (!state.hadUdev) run(["dpkg", "--purge", "udev"]);
	if (state.maskedTrigger)
		run(["rm", "-f", `${UNITS}/systemd-udev-trigger.service`]);
	if (!state.hadRunUdev) run(["rm", "-rf", "/run/udev"]);
	if (!state.hadDevDisk) run(["rm", "-rf", "/dev/disk"]);
	run(["systemctl", "daemon-reload"]);
	if (state.udevRan.length === 0) return;
	run(["systemctl", "start", ...state.udevRan]);
	// The loop devices of this file are let go by now: its rules are told so once more, as at a start of the container.
	for (const disk of disks)
		if (backing(disk.dev) === "")
			run([
				"udevadm",
				"trigger",
				"--action=change",
				`/sys/class/block/${disk.name}`,
			]);
}

/** Takes away what the data disk cases leave: machines, holders, units, mounts, loop devices. */
function removeCases(): void {
	for (const name of DOMAINS)
		run(["virsh", "-c", "qemu:///system", "undefine", name, "--nvram"]);
	for (const name of DOMAINS)
		run(["virsh", "-c", "qemu:///system", "undefine", name]);
	run(["systemctl", "stop", HOLD_UNIT]);
	for (const slot of SLOTS) {
		if (!exists(unitFile(slot))) continue;
		run(["systemctl", "disable", "--now", unitName(slot)]);
		run(["rm", "-f", unitFile(slot)]);
	}
	for (const slot of SLOTS)
		run([
			"bash",
			"-c",
			`for i in 1 2 3 4; do findmnt ${ROOT}/${slot} >/dev/null || break; umount ${ROOT}/${slot} || umount -l ${ROOT}/${slot}; done`,
		]);
	run([
		"bash",
		"-c",
		`rm -rf ${UNITS}/dev-disk-by*uuid-*.device.d/50-neo-timeout.conf; rmdir ${UNITS}/dev-disk-by*uuid-*.device.d 2>/dev/null; systemctl daemon-reload; systemctl reset-failed 'srv-disks-*' 2>/dev/null; true`,
	]);
}

describe.skipIf(skipRealHost)("data disks on the dev target", () => {
	const missing: string[] = [];
	let local = "";

	beforeAll(() => {
		// Inside a container, and nowhere else: this file mounts, formats and writes units.
		if (run(["test", "-e", "/.dockerenv"]).status !== 0)
			throw new Error(
				"not the dev target: this test only runs in its container",
			);
		ok(["rm", "-rf", WORK]);
		ok(["mkdir", "-p", REMOTE, MNT]);
		ok(["touch", `${WORK}/loops`]);
		// The image may lack the tools the checks and the disks of this file need before neod's installer brings them.
		aptGet("e2fsprogs xfsprogs");
		// The container has the nodes of the loop devices the machine had when it started; more are needed here.
		state.madeNodes = sh(
			"for i in $(seq 0 63); do [ -e /dev/loop$i ] || { mknod /dev/loop$i b 7 $i && echo /dev/loop$i; }; done; true",
		)
			.split("\n")
			.filter(Boolean);
	}, 600_000);

	afterAll(() => {
		removeCases();
		run(["rm", "-f", ALLOW, `/dev/neo-dd-${process.pid}`]);
		// Both hold a copy of the mounts that were there when they started.
		run(["systemctl", "stop", "neo-helper.service", "neo.service"]);
		run(["systemctl", "stop", NODES_UNIT]);
		run(["bash", "-c", `umount ${MNT} 2>/dev/null; true`]);
		if (state.slotDisk)
			run(["bash", "-c", `umount ${ROOT} || umount -l ${ROOT}`]);
		if (state.rootMade) run(["rmdir", ROOT]);
		for (const disk of disks) detachLoop(disk);
		run(["udevadm", "settle", "--timeout=20"]);
		run([
			"bash",
			"-c",
			`for d in ${disks.map((d) => d.dev).join(" ")}; do rm -f "$d"p*; done; true`,
		]);
		stopUdev();
		for (const node of state.madeNodes) run(["rm", "-f", node]);
		run(["rm", "-rf", WORK]);
		run(["systemctl", "start", "neo.service"]);
		if (local !== "") rmSync(local, { recursive: true, force: true });
	}, 300_000);

	describe("what this dev target must give", () => {
		const need = (what: string, check: () => void, timeout = 120_000) =>
			it(
				what,
				() => {
					try {
						check();
					} catch (error) {
						missing.push(what);
						throw error;
					}
				},
				timeout,
			);

		need("a system disk with the immutable flag at /srv/disks", () => {
			// The container's root is an overlay, which has no file flags: an ext4 image stands for the system disk there.
			expect(run(["findmnt", ROOT]).status).not.toBe(0);
			expect(sh(`ls ${UNITS}/srv-disks-* 2>/dev/null || true`)).toBe("");
			state.rootMade = !exists(ROOT);
			ok(["mkdir", "-p", ROOT]);
			const disk = loop("system", 64);
			sh(`mkfs.ext4 -q -F ${own(disk)} && mount ${own(disk)} ${ROOT}`);
			state.slotDisk = disk;
			sh(
				`mkdir ${ROOT}/probe && chattr +i ${ROOT}/probe && ! touch ${ROOT}/probe/x && chattr -i ${ROOT}/probe && rmdir ${ROOT}/probe`,
			);
		});

		need(
			"udev with by-uuid links and device units for loop disks",
			() => {
				startUdev();
				writeInTarget(`${WORK}/nodes.sh`, NODES_SCRIPT);
				ok([
					"systemd-run",
					`--unit=${NODES_UNIT}`,
					"--collect",
					"bash",
					`${WORK}/nodes.sh`,
				]);
				const disk = loop("udev", 64);
				sh(`mkfs.ext4 -q -F ${own(disk)}`);
				udev(disk);
				const link = `/dev/disk/by-uuid/${uuidOf(disk.dev)}`;
				expect(sh(`readlink -f ${link}`).trim()).toBe(disk.dev);
				// systemd reads udev's events a moment after they are settled.
				expect(
					sh(
						`unit="$(systemd-escape -p --suffix=device ${link})"; for i in $(seq 1 25); do systemctl is-active --quiet "$unit" && break; sleep 0.2; done; systemctl show -p ActiveState --value "$unit"`,
					).trim(),
				).toBe("active");
				detachLoop(disk);
			},
			600_000,
		);

		need("a closed device policy that holds", () => {
			const a = loop("policy-a", 16);
			const b = loop("policy-b", 16);
			const read = (allowed: Disk, target: Disk) =>
				run([
					"systemd-run",
					"--wait",
					"--pipe",
					"--collect",
					"-p",
					"DevicePolicy=closed",
					"-p",
					`DeviceAllow=${allowed.dev} r`,
					"dd",
					`if=${target.dev}`,
					"of=/dev/null",
					"bs=4096",
					"count=1",
				]).status;
			expect(read(a, a)).toBe(0);
			expect(read(a, b)).not.toBe(0);
			detachLoop(a);
			detachLoop(b);
		});

		need("xfs and btrfs mounts", () => {
			const x = loop("mounts-xfs", 512);
			sh(`mkfs.xfs -q -f ${own(x)}`);
			inside(x, "touch made");
			const b = loop("mounts-btrfs", 256);
			sh(`mkfs.btrfs -q -f ${own(b)}`);
			inside(b, "touch made");
			detachLoop(x);
			detachLoop(b);
		});

		need("a shutdown of a mounted file system", () => {
			const disk = loop("shutdown", 64);
			sh(`mkfs.ext4 -q -F ${own(disk)}`);
			pull(disk, "touch made");
			expect(features(disk.dev)).toContain("needs_recovery");
			detachLoop(disk);
		});
	});

	describe("with neod installed", () => {
		beforeAll(() => {
			if (missing.length > 0)
				throw new Error(`the dev target lacks: ${missing.join("; ")}`);
			local = mkdtempSync(join(tmpdir(), "neo-data-disks-test-"));
			execFileSync("tar", ["-xzf", releaseTarball(), "-C", local]);
			execFileSync("docker", ["cp", `${local}/.`, `${container}:${REMOTE}/`]);
			const result = installWithoutUdev();
			if (result.status !== 0)
				throw new Error(
					`install.sh failed (${result.status}): ${result.err}\n${result.out}`,
				);
			sh(`install -m 0644 -o root -g root /dev/null ${ALLOW}`);
		}, 15 * 60_000);

		const loginUser = () =>
			sh("sed -n 's/^NEO_LOGIN_USER=//p' /etc/neo/neo.env")
				.trim()
				.replace(/["']/g, "");

		it("has eight folders, root's and immutable, that nothing can be written into, also by the helper", () => {
			for (const slot of SLOTS) {
				expect(sh(`stat -c '%U:%G %a' ${ROOT}/${slot}`).trim(), slot).toBe(
					"root:root 755",
				);
				expect(sh(`lsattr -d ${ROOT}/${slot}`).split(" ")[0], slot).toContain(
					"i",
				);
				expect(run(["touch", `${ROOT}/${slot}/x`]).status, slot).not.toBe(0);
			}
			expect(
				sh("systemctl show -p ReadWritePaths --value neo-helper.service"),
			).not.toContain("/srv");
		});

		it("systemd takes the sandbox of every step of Docker's store, node runs in it and can make no socket", () => {
			const tries =
				"try { require('node:net').createServer().on('error', (e) => console.log(e.code)).listen('/run/x') } catch (e) { console.log(e.code) }";
			for (const action of ["look", "copy", "compare", "remove"] as const) {
				const out = run([
					"systemd-run",
					"--quiet",
					"--wait",
					"--collect",
					"--pipe",
					...sandboxOf(action, action === "copy" ? WORK : null).flatMap((p) => [
						"-p",
						p,
					]),
					"/opt/neo/node/bin/node",
					"-e",
					tries,
				]);
				expect(`${out.status} ${out.out}${out.err}`.trim(), action).toBe(
					"0 EPERM",
				);
			}
		});

		it("looks at disks without changing one byte: files on ext4 and xfs, a blank one, one pulled out", async () => {
			const files = loop("look-ext4", 128);
			makeFs(files, "ext4", "echo hello > hello.txt; mkdir photos");
			const xfs = loop("look-xfs", 512);
			makeFs(xfs, "xfs", "echo hello > hello.txt");
			const blank = loop("look-blank", 64);
			udev(blank);
			// A deleted file that is still open and a log that was not written out: a mount would finish both.
			const pulled = loop("look-pulled", 128);
			sh(`mkfs.ext4 -q -F ${own(pulled)}`);
			pull(
				pulled,
				"echo a > kept; exec 3> gone; head -c 65536 /dev/urandom >&3; rm gone; sync; echo b > later",
			);
			udev(pulled);
			expect(features(pulled.dev)).toMatch(/needs_recovery/);
			const xfsPulled = loop("look-xfs-pulled", 512);
			sh(`mkfs.xfs -q -f ${own(xfsPulled)}`);
			pull(xfsPulled, "echo a > kept; mkdir later");
			udev(xfsPulled);

			const before = [files, xfs, blank, pulled, xfsPulled].map(bytes);
			expect(await peek(files)).toMatchObject({
				blank: false,
				fsType: "ext4",
				cannotKeep: null,
				entries: ["hello.txt", "photos"],
				marker: null,
			});
			expect(await peek(xfs)).toMatchObject({
				fsType: "xfs",
				cannotKeep: null,
				entries: ["hello.txt"],
			});
			expect(await peek(blank)).toMatchObject({
				blank: true,
				cannotKeep: null,
				partitions: [],
			});
			expect(await peek(pulled)).toMatchObject({
				fsType: "ext4",
				cannotKeep: null,
			});
			expect(await peek(xfsPulled)).toMatchObject({
				fsType: "xfs",
				cannotKeep: null,
			});
			expect([files, xfs, blank, pulled, xfsPulled].map(bytes)).toEqual(before);
			for (const disk of [files, xfs, blank, pulled, xfsPulled])
				detachLoop(disk);
		});

		it("erases a blank drive and makes it a data disk the login user can write to", async () => {
			const disk = loop("erase", 256);
			udev(disk);
			const progress: string[] = [];
			const made = await helper().call(
				"datadisk.erase",
				{
					...(await pin(disk)),
					slot: "disk1",
					holdsFiles: false,
					label: "data",
				},
				{ onProgress: (p) => progress.push(p.step) },
			);
			const partition = `${disk.dev}p1`;
			expect(made.partition).toBe(partition);
			expect(progress).toContain("erase");
			expect(sh(`blkid -p -o value -s PTUUID ${own(disk)}`).trim()).toMatch(
				/^[0-9a-f-]{36}$/,
			);
			expect(uuidOf(partition)).toBe(made.uuid);
			udev(disk);

			const id = diskId();
			await helper().call("datadisk.attach", {
				driveId: made.driveId,
				expect: made.expect,
				partition,
				uuid: made.uuid,
				slot: "disk1",
				diskId: id,
				takeOver: false,
			});
			expect(mountedAt("disk1")).toBe(partition);
			const options = sh(`findmnt -n -o OPTIONS ${ROOT}/disk1`).trim();
			for (const option of ["rw", "nosuid", "nodev", "noatime"])
				expect(options.split(",")).toContain(option);
			expect(options).toContain("errors=remount-ro");
			const user = loginUser();
			const group = sh(`id -gn ${user}`).trim();
			expect(sh(`stat -c '%U:%G %a' ${ROOT}/disk1`).trim()).toBe(
				`root:${group} 1775`,
			);
			expect(sh(`stat -c '%U:%G %a' ${ROOT}/disk1/neod`).trim()).toBe(
				"root:root 755",
			);
			expect(sh(`stat -c '%U %a' ${ROOT}/disk1/.neod-disk`).trim()).toBe(
				"root 644",
			);
			expect(JSON.parse(sh(`cat ${ROOT}/disk1/.neod-disk`))).toMatchObject({
				diskId: id,
				slot: "disk1",
				fsUuid: made.uuid,
			});
			ok(["touch", `${ROOT}/disk1/mine`], user);
			expect(run(["rmdir", `${ROOT}/disk1/neod`], user).status).not.toBe(0);
			expect(
				run(["rm", "-f", `${ROOT}/disk1/.neod-disk`], user).status,
			).not.toBe(0);
			expect(sh(`systemctl is-enabled ${unitName("disk1")}`).trim()).toBe(
				"enabled",
			);
			const status = await helper().call("datadisk.status", {});
			expect(status.slots).toContainEqual(
				expect.objectContaining({
					slot: "disk1",
					present: true,
					mounted: true,
					ours: true,
					readOnly: false,
					markerDiskId: id,
				}),
			);
			await detach("disk1");
			detachLoop(disk);
		});

		it("does not erase a drive with files unless that was said, and erases it when it was", async () => {
			const disk = loop("erase-files", 256);
			makeFs(disk, "ext4", "echo mine > mine.txt");
			const before = bytes(disk);
			await expect(erase(disk, "disk2", false)).rejects.toMatchObject({
				code: "CONFLICT",
			});
			expect(bytes(disk)).toBe(before);
			const made = await erase(disk, "disk2", true);
			expect(made.partition).toBe(`${disk.dev}p1`);
			detachLoop(disk);
		});

		it("keeps the files of ext4 and xfs as they are: no owner and no mode changes", async () => {
			for (const fs of ["ext4", "xfs"] as const) {
				const disk = loop(`keep-${fs}`, fs === "xfs" ? 512 : 128);
				makeFs(
					disk,
					fs,
					"mkdir -p a/b; echo one > a/b/one; chown -R 1234:1234 a; chmod 0700 a; chown 1234:1234 .; chmod 0750 .",
				);
				const list =
					"find . ! -name neod ! -name .neod-disk ! -name lost+found -printf '%p %U:%G %m\\n' | sort";
				const before = inside(disk, list);
				udev(disk);
				expect(await attach(disk, "disk2")).toMatchObject({ fsType: fs });
				expect(mountedAt("disk2")).toBe(disk.dev);
				expect(sh(`cd ${ROOT}/disk2 && ${list}`)).toBe(before);
				expect(exists(`${ROOT}/disk2/neod`)).toBe(true);
				await detach("disk2");
				expect(exists(unitFile("disk2"))).toBe(false);
				detachLoop(disk);
			}
		});

		it("finishes what a pulled disk left open and keeps it: ext4 journal and orphans, the xfs log", async () => {
			const disk = loop("pulled-ext4", 128);
			sh(`mkfs.ext4 -q -F ${own(disk)}`);
			pull(
				disk,
				"echo a > kept; sync; exec 3> gone; head -c 65536 /dev/urandom >&3; rm gone; sync; echo b > later",
			);
			udev(disk);
			expect(features(disk.dev)).toMatch(/needs_recovery/);
			await attach(disk, "disk3");
			expect(sh(`cat ${ROOT}/disk3/kept`).trim()).toBe("a");
			await detach("disk3");
			expect(features(disk.dev)).not.toMatch(/needs_recovery|orphan_present/);
			detachLoop(disk);

			const xfs = loop("pulled-xfs", 512);
			sh(`mkfs.xfs -q -f ${own(xfs)}`);
			pull(xfs, "echo a > kept; sync; mkdir later");
			udev(xfs);
			expect(sh(`xfs_repair -n ${own(xfs)} 2>&1 || true`)).toContain(
				"ignored because the -n option",
			);
			await attach(xfs, "disk3");
			expect(sh(`cat ${ROOT}/disk3/kept`).trim()).toBe("a");
			await detach("disk3");
			detachLoop(xfs);
		});

		it("plays a journal that is only half written up to its last commit", async () => {
			const disk = loop("half", 128);
			sh(`mkfs.ext4 -q -F ${own(disk)}`);
			inside(disk, "echo old-a > fa; echo old-b > fb");
			const block = (name: string) =>
				sh(`debugfs -R "blocks /${name}" ${own(disk)} 2>/dev/null`).trim();
			// Two transactions for the blocks of the two files: the first is committed, the second is not.
			sh(
				`cd ${WORK} && { printf 'new-a\\n'; head -c 4090 /dev/zero; } > na && { printf 'new-b\\n'; head -c 4090 /dev/zero; } > nb
printf 'journal_open\\njournal_write -b %s na\\njournal_write -b %s -c nb\\njournal_close\\n' ${block("fa")} ${block("fb")} > journal
debugfs -w -f journal ${own(disk)}`,
			);
			udev(disk);
			expect(features(disk.dev)).toMatch(/needs_recovery/);
			await attach(disk, "disk3");
			expect(sh(`cat ${ROOT}/disk3/fa`).replaceAll("\0", "").trim()).toBe(
				"new-a",
			);
			expect(sh(`head -c 5 ${ROOT}/disk3/fb`)).toBe("old-b");
			await detach("disk3");
			detachLoop(disk);
		});

		it.each([
			[
				"a block size that is not the file system's",
				12,
				"\\000\\000\\010\\000",
			],
			["a length longer than its file", 16, "\\000\\020\\000\\000"],
		])(
			"refuses a disk whose journal has %s, and changes nothing",
			async (what, offset, value) => {
				const disk = loop(`journal-${offset}`, 128);
				// Blocks of 4 KiB, so that the place of the journal's own superblock is known.
				sh(`mkfs.ext4 -q -F -b 4096 ${own(disk)}`);
				pull(disk, "echo a > kept");
				const at = Number(
					sh(`debugfs -R "bmap <8> 0" ${own(disk)} 2>/dev/null`).trim(),
				);
				expect(at, what).toBeGreaterThan(0);
				sh(
					`printf '${value}' | dd of=${own(disk)} bs=1 seek=${at * 4096 + offset} conv=notrunc status=none`,
				);
				udev(disk);
				await refusesUnchanged(
					disk,
					"disk4",
					/could not check this disk\. neod did not delete any of its files/,
				);
				detachLoop(disk);
			},
		);

		it("refuses a damaged disk that says it is clean, ext4 and xfs, and neither repairs it nor puts anything on it", async () => {
			const disk = loop("damaged-ext4", 128);
			sh(`mkfs.ext4 -q -F ${own(disk)}`);
			inside(disk, "head -c 65536 /dev/urandom > big");
			// A block of a file marked as free.
			sh(
				`debugfs -w -R "freeb $(debugfs -R 'bmap /big 0' ${own(disk)} 2>/dev/null)" ${own(disk)}`,
			);
			udev(disk);
			await refusesUnchanged(disk, "disk4", /file system has errors/);
			expect(await peek(disk)).toMatchObject({ fsType: "ext4" });
			detachLoop(disk);

			const xfs = loop("damaged-xfs", 512);
			sh(`mkfs.xfs -q -f ${own(xfs)}`);
			sh(`xfs_db -x -c "sb 0" -c "write fdblocks 5" ${own(xfs)}`);
			udev(xfs);
			// xfs_repair answers the same for damage and for a log it left aside, so an xfs disk is mounted once before it is
			// called damaged: its bytes change, the damage stays and nothing of neod's is put on it.
			await expect(attach(xfs, "disk4")).rejects.toMatchObject({
				message: expect.stringMatching(/file system has errors/),
			});
			expect(exists(unitFile("disk4"))).toBe(false);
			expect(mountedAt("disk4")).toBe("");
			expect(
				sh(`xfs_repair -n ${own(xfs)} >/dev/null 2>&1 || echo $?`).trim(),
			).toBe("1");
			inside(xfs, "test ! -e neod; test ! -e .neod-disk");
			detachLoop(xfs);
		});

		it("refuses a disk with a link called neod, another neod's marker, and a copy of a disk", async () => {
			const link = loop("link", 128);
			makeFs(link, "ext4", "ln -s /etc neod");
			await refusesUnchanged(
				link,
				"disk4",
				/named neod is already on this disk/,
			);
			detachLoop(link);

			const foreign = loop("foreign", 128);
			makeFs(
				foreign,
				"ext4",
				`mkdir -p neod/apps/shop neod/machines; printf '{"format":"neod-disk","v":1,"diskId":"${"a".repeat(32)}","slot":"disk1","fsUuid":"00000000-0000-4000-8000-000000000000","createdAt":1}\\n' > .neod-disk`,
			);
			expect(await peek(foreign)).toMatchObject({
				marker: {
					diskId: "a".repeat(32),
					slot: "disk1",
					fsUuid: "00000000-0000-4000-8000-000000000000",
				},
				empty: true,
				neod: ["apps"],
				cannotKeep: null,
			});
			await refusesUnchanged(foreign, "disk4", /data disk of another neod/);
			await attach(foreign, "disk4", { takeOver: true });
			await detach("disk4");

			// The same file system twice.
			sh("sync");
			ok(["cp", "--sparse=always", foreign.image, `${WORK}/twin.img`]);
			const twin = loop("twin", 128);
			udev(twin);
			await refusesUnchanged(twin, "disk4", /same file system id/);
			detachLoop(twin);
			detachLoop(foreign);
		});

		it("stops, starts, makes the folders, ejects, detaches and restores", async () => {
			const disk = loop("life", 256);
			makeFs(disk, "ext4", "echo mine > mine.txt");
			await attach(disk, "disk5");
			const uuid = uuidOf(disk.dev);

			await helper().call("datadisk.stop", slotArg("disk5"));
			expect(mountedAt("disk5")).toBe("");
			// it stays off over a restart of the host, until it is used again
			const enabled = () =>
				sh(`systemctl is-enabled ${unitName("disk5")} || true`).trim();
			expect(enabled()).toBe("disabled");
			await helper().call("datadisk.start", slotArg("disk5"));
			expect(mountedAt("disk5")).toBe(disk.dev);
			expect(enabled()).toBe("enabled");

			for (const folder of ["apps", "drop"] as const)
				await helper().call("datadisk.folder", {
					slot: "disk5",
					folder,
				});
			// only root makes and removes in it: each app's data has a closed folder there
			expect(sh(`stat -c '%U:%G %a' ${ROOT}/disk5/neod/apps`).trim()).toBe(
				"root:neo-stacks 750",
			);
			expect(sh(`stat -c '%U:%G %a' ${ROOT}/disk5/neod/drop`).trim()).toBe(
				"neo:neo 700",
			);

			expect(
				await helper().call("datadisk.eject", {
					slot: "disk5",
					...(await pin(disk)),
				}),
			).toEqual({ poweredOff: false });
			expect(mountedAt("disk5")).toBe("");
			await helper().call("datadisk.start", slotArg("disk5"));

			await detach("disk5");
			expect(exists(unitFile("disk5"))).toBe(false);
			expect(mountedAt("disk5")).toBe("");
			expect(inside(disk, "cat mine.txt").trim()).toBe("mine");
			udev(disk);

			const restore = {
				slot: "disk5" as const,
				uuid,
				fsType: "ext4" as const,
				removable: true,
				encrypted: false,
			};
			expect(await helper().call("datadisk.restore", restore)).toEqual({
				ok: true,
				mounted: true,
			});
			expect(mountedAt("disk5")).toBe(disk.dev);
			await detach("disk5");

			detachLoop(disk);
			udev(disk);
			await expect(
				helper().call("datadisk.restore", restore),
			).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.stringMatching(/Connect the disk first/),
			});
		});

		it("fails the start of a disk that is away within seconds, writes nothing in its place, and takes it back", async () => {
			const disk = loop("away", 128);
			makeFs(disk, "ext4", "echo mine > mine.txt");
			await attach(disk, "disk6");
			await helper().call("datadisk.stop", slotArg("disk6"));
			detachLoop(disk);
			udev(disk);

			const from = Date.now();
			await expect(
				helper().call("datadisk.start", slotArg("disk6")),
			).rejects.toMatchObject({
				code: "UNAVAILABLE",
				message: expect.stringMatching(/did not mount/),
			});
			expect(Date.now() - from).toBeLessThan(45_000);
			expect(mountedAt("disk6")).toBe("");
			expect(sh(`ls -A ${ROOT}/disk6`)).toBe("");
			// Wanted by the boot, never required by it.
			expect(
				sh("systemctl show -p Requires --value local-fs.target"),
			).not.toContain("srv-disks-");
			const status = await helper().call("datadisk.status", {});
			expect(status.slots).toContainEqual(
				expect.objectContaining({
					slot: "disk6",
					present: false,
					mounted: false,
				}),
			);

			const back = loop("away", 128);
			udev(back);
			await helper().call("datadisk.start", slotArg("disk6"));
			expect(sh(`cat ${ROOT}/disk6/mine.txt`).trim()).toBe("mine");
			await detach("disk6");
			detachLoop(back);
		});

		it("locks the disks of a machine and no others, and the disks of a pool", async () => {
			const taken = loop("machine", 128);
			makeFs(taken, "ext4");
			const free = loop("no-machine", 128);
			makeFs(free, "ext4");
			const also = loop("machine-also", 128);
			makeFs(also, "ext4");
			// One named by a link in the host's own /dev, which the helper does not have, and one by a link elsewhere.
			const named = `/dev/neo-dd-${process.pid}`;
			const elsewhere = `${WORK}/machine-disk`;
			ok(["ln", "-sfn", taken.dev, named]);
			ok(["ln", "-sfn", also.dev, elsewhere]);
			ok([
				"qemu-img",
				"create",
				"-q",
				"-f",
				"qcow2",
				`${WORK}/plain.qcow2`,
				"64M",
			]);
			const define = (name: string, source: string) => {
				writeInTarget(
					`${WORK}/${name}.xml`,
					`<domain type='qemu'><name>${name}</name><memory unit='MiB'>64</memory><vcpu>1</vcpu><os><type>hvm</type></os><devices>${source}</devices></domain>`,
				);
				ok(["virsh", "-c", "qemu:///system", "define", `${WORK}/${name}.xml`]);
			};
			define(
				DOMAINS[0] as string,
				`<disk type='block' device='disk'><source dev='${named}'/><target dev='vda' bus='virtio'/></disk><disk type='block' device='disk'><source dev='${elsewhere}'/><target dev='vdb' bus='virtio'/></disk>`,
			);
			define(
				DOMAINS[1] as string,
				`<disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='${WORK}/plain.qcow2'/><target dev='vda' bus='virtio'/></disk>`,
			);
			try {
				const listed = await drives();
				const reason = (disk: Disk) =>
					listed.find((d) => d.path === disk.dev)?.lockedReason;
				expect(reason(taken)).toBe("A virtual machine uses this disk");
				expect(reason(also)).toBe("A virtual machine uses this disk");
				expect(reason(free)).toBeNull();
				const before = bytes(taken);
				await expect(peek(taken)).rejects.toMatchObject({ code: "CONFLICT" });
				await expect(erase(taken, "disk7", true)).rejects.toMatchObject({
					code: "CONFLICT",
					message: "A virtual machine uses this disk",
				});
				expect(bytes(taken)).toBe(before);
				expect(await peek(free)).toMatchObject({ cannotKeep: null });
			} finally {
				for (const name of DOMAINS)
					run(["virsh", "-c", "qemu:///system", "undefine", name]);
				run(["rm", "-f", named]);
			}
			detachLoop(also);

			const one = loop("pool-1", 256);
			const two = loop("pool-2", 256);
			sh(`mkfs.btrfs -q -f -d single -m single ${own(one)} ${own(two)}`);
			udev(one);
			udev(two);
			const sentence =
				"A disk of a btrfs file system over several disks. Clear it elsewhere first, then neod can use it.";
			const listed = await drives();
			for (const disk of [one, two])
				expect(listed.find((d) => d.path === disk.dev)?.lockedReason).toBe(
					sentence,
				);
			const before = [one, two].map(bytes);
			await expect(erase(one, "disk7", true)).rejects.toMatchObject({
				message: sentence,
			});
			expect([one, two].map(bytes)).toEqual(before);
			for (const disk of [taken, free, one, two]) detachLoop(disk);
		});

		it("writes nothing to a drive that somebody holds, and never formats a data disk", async () => {
			const held = loop("held", 256);
			sh(
				`printf 'label: gpt\\nsize=64MiB\\nsize=64MiB\\n' | sfdisk -q ${own(held)}`,
			);
			udev(held);
			sh(`mkfs.ext4 -q -F ${own(held)}p1 && mkfs.ext4 -q -F ${own(held)}p2`);
			udev(held);
			ok([
				"systemd-run",
				`--unit=${HOLD_UNIT}`,
				"--collect",
				"/opt/neo/node/bin/node",
				"-e",
				"const fs=require('node:fs');fs.openSync(process.argv[1],fs.constants.O_RDONLY|fs.constants.O_EXCL);setTimeout(()=>{},600000)",
				`${held.dev}p1`,
			]);
			try {
				sh(`sleep 1; systemctl is-active ${HOLD_UNIT}`);
				const before = bytes(held);
				await expect(erase(held, "disk7", true)).rejects.toMatchObject({
					message: expect.stringMatching(/Something is using this drive/),
				});
				const pinned = await pin(held);
				await expect(
					helper().call("drive.partition", {
						...pinned,
						table: "gpt",
						parts: [{ sizeBytes: "rest", fs: "ext4", label: "" }],
					}),
				).rejects.toMatchObject({
					message: expect.stringMatching(/Something is using this drive/),
				});
				expect(bytes(held)).toBe(before);
			} finally {
				run(["systemctl", "stop", HOLD_UNIT]);
			}
			detachLoop(held);

			const data = loop("data", 128);
			makeFs(data, "ext4");
			await attach(data, "disk7");
			await expect(
				helper().call("drive.format", {
					...(await pin(data)),
					target: data.dev,
					fs: "ext4",
					label: "",
				}),
			).rejects.toMatchObject({
				code: "CONFLICT",
				message: "A data disk of neod",
			});
			await detach("disk7");
			detachLoop(data);
		});

		const top = (slot: string) =>
			sh(
				`stat -c '%U:%G %a' ${ROOT}/${slot}; lsattr -d ${ROOT}/${slot} | cut -d' ' -f1`,
			);

		it("is installed a second time with a disk mounted: the folders and the disk stay as they are", async () => {
			const disk = loop("again", 128);
			makeFs(disk, "ext4", "chown 1234:1234 .; chmod 0750 .");
			await attach(disk, "disk8");
			const before = SLOTS.map(top);
			const result = installWithoutUdev();
			expect(result.status, result.err).toBe(0);
			expect(SLOTS.map(top)).toEqual(before);
			expect(mountedAt("disk8")).toBe(disk.dev);
			await detach("disk8");
			detachLoop(disk);
		}, 900_000);

		it("takes off at uninstall what is neod's, leaves what is not, and keeps every file", async () => {
			const attached = async (label: string, slot: string) => {
				const disk = loop(label, 128);
				makeFs(disk, "ext4", `echo ${label} > mine.txt`);
				await attach(disk, slot);
				return disk;
			};
			const plain = await attached("un-plain", "disk1");
			const covered = await attached("un-covered", "disk2");
			const detached = await attached("un-detached", "disk3");
			ok(["mount", "-t", "tmpfs", "tmpfs", `${ROOT}/disk2`]);
			// The kernel keeps a loop device that is let go while mounted, until it is unmounted.
			ok(["losetup", "-d", own(detached)]);

			const uninstallStep = () =>
				ok([
					"bash",
					"-c",
					`set -euo pipefail; . ${REMOTE}/neo/install/lib.sh; data_disks_remove ${ROOT} ${UNITS}`,
				]);
			const out = uninstallStep();
			for (const slot of ["disk1", "disk3"]) {
				expect(mountedAt(slot), out).toBe("");
				expect(exists(unitFile(slot)), out).toBe(false);
				expect(exists(`${ROOT}/${slot}`), out).toBe(false);
			}
			expect(mountedAt("disk2"), out).toBe("tmpfs");
			expect(exists(unitFile("disk2"))).toBe(true);
			expect(out).toContain(
				`something else is mounted at ${ROOT}/disk2, so neod left it`,
			);
			// Under what was mounted over it the disk is still there, and a second run takes it off.
			ok(["umount", `${ROOT}/disk2`]);
			expect(mountedAt("disk2")).toBe(covered.dev);
			uninstallStep();
			expect(mountedAt("disk2")).toBe("");
			expect(exists(unitFile("disk2"))).toBe(false);

			// The files are all there; the disk that was let go is put on its file again.
			const back = loop("un-detached", 128);
			for (const [disk, label] of [
				[plain, "un-plain"],
				[covered, "un-covered"],
				[back, "un-detached"],
			] as const)
				expect(inside(disk, "cat mine.txt").trim()).toBe(label);
			for (const disk of [plain, covered, back]) detachLoop(disk);
		});
	});
});
