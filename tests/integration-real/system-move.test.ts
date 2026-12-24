import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { container, root, run, sh, skipRealHost } from "./helpers.js";

// install/tools/system-move against the REAL sfdisk, cryptsetup, mkfs, rsync and mount, on loop disks in the dev target (the one real host a test may
// touch). The "new disk" is a 40 GiB sparse loop disk with a reserve of 4 GiB instead of 48; `/` of the move is a scratch tree (NEO_CONV_ROOT), never
// the dev target's own root; the checks about the running host are switched off by tests/integration-real/system-move-driver.sh (the unit tests cover
// them). Not covered here: the cut-over, the boot chain and the firmware (QEMU, milestone 5).
//
// The tests of one describe depend on each other (prepare, then copy), in file order.

const MINUTES = 60_000;
const WORK = "/var/tmp/neo-move-it";
const INSTALL = `${WORK}/install`;
const DRIVER = `${WORK}/driver/system-move-driver.sh`;
const RUN = "/run/neo-move-it";
const PW = "an-integration-test-password-42";
const SECRET = "NEO-MOVE-IT-SECRET-5d1c9e";
const GIB = 1024 ** 3;
// move_layout for a 40 GiB disk with a 4 GiB reserve: ESP 1 GiB at 1 MiB, /boot 2 GiB, the root up to the reserve (MiB)
const NEW_MIB = 40 * 1024;
const ROOT_START_MIB = 1 + 1024 + 2048;
const ROOT_MIB = NEW_MIB - 4 * 1024 - ROOT_START_MIB;
const SECTORS = (mib: number) => mib * 2048;

const loops: string[] = [];

const cp = (from: string, to: string) =>
	execFileSync("docker", ["cp", from, `${container}:${to}`]);

/** a sparse file as a loop disk with its partitions scanned; returns /dev/loopN */
function loopDisk(name: string, bytes: number): string {
	const dev = sh(
		`truncate -s ${bytes} ${WORK}/${name}.img && losetup -P --find --show ${WORK}/${name}.img`,
	).trim();
	loops.push(dev);
	return dev;
}

/** a scratch `/`: files the copy must carry, with the secret in three places */
function scratchRoot(name: string): string {
	const dir = `${RUN}/${name}`;
	sh(
		[
			`rm -rf ${dir} && mkdir -p ${dir}/etc/neo ${dir}/boot ${dir}/home/user ${dir}/var/lib/docker/volumes/x/_data ${dir}/var/lib/neo`,
			`echo neo-host > ${dir}/etc/hostname`,
			`echo 'NEO_SESSION_KEY=${SECRET}' > ${dir}/etc/neo/neo.env`,
			`echo '${SECRET} home' > ${dir}/home/user/note.txt`,
			`echo '${SECRET} volume' > ${dir}/var/lib/docker/volumes/x/_data/db`,
			`echo kernel > ${dir}/boot/vmlinuz-6.12.0`,
			`echo initrd > ${dir}/boot/initrd.img-6.12.0`,
		].join("\n"),
	);
	return dir;
}

interface Driven {
	status: number;
	out: string;
	err: string;
}

function drive(
	scratch: string,
	cmd: string,
	args: string[],
	stdin: string[],
	timeoutMs = 20 * MINUTES,
): Driven {
	const r = spawnSync(
		"docker",
		["exec", "-i", container, "bash", DRIVER, INSTALL, scratch, cmd, ...args],
		{
			encoding: "utf8",
			input: stdin.length > 0 ? `${stdin.join("\n")}\n` : "",
			timeout: timeoutMs,
		},
	);
	return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** a command with stdin in the dev target */
function withInput(args: string[], input: string) {
	const r = spawnSync("docker", ["exec", "-i", container, ...args], {
		encoding: "utf8",
		input,
	});
	return { status: r.status ?? -1, out: r.stdout, err: r.stderr };
}

const part = (disk: string, n: number) => `${disk}p${n}`;
const serialOf = (disk: string) => `LOOP${disk.replace("/dev/", "")}`;
/**
 * How many NUL-separated records of a raw device hold one of the needles. -z keeps a record short in the zeros of a sparse disk (a line of 33 GiB of
 * zeros would be read into memory whole); the needles have no NUL.
 */
function rawHits(dev: string, ...needles: string[]): number {
	const args = needles.flatMap((n) => ["-e", n]);
	const r = spawnSync(
		"docker",
		[
			"exec",
			container,
			"env",
			"LC_ALL=C",
			"grep",
			"-a",
			"-z",
			"-c",
			"-F",
			...args,
			dev,
		],
		{ encoding: "utf8", timeout: 15 * MINUTES },
	);
	sh("sync");
	// grep -c prints 0 and exits 1 when nothing matches; a real failure prints nothing
	if (!/^\d+\n?$/.test(r.stdout))
		throw new Error(`grep on ${dev} failed: ${r.stderr}`);
	return Number(r.stdout.trim());
}

describe.skipIf(skipRealHost)(
	"the system move on loop disks in the dev target",
	() => {
		let old = "";

		beforeAll(() => {
			const missing = run([
				"bash",
				"-c",
				// bash's `command -v a b c` succeeds when ANY of them is found, so ask for each one
				"for c in sfdisk cryptsetup rsync mkfs.ext4 mkfs.vfat; do command -v $c >/dev/null || exit 1; done",
			]);
			if (missing.status !== 0) {
				const r = run(
					[
						"bash",
						"-c",
						"DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends cryptsetup rsync e2fsprogs dosfstools fdisk",
					],
					undefined,
					15 * MINUTES,
				);
				if (r.status !== 0) throw new Error(`apt-get failed: ${r.err}`);
			}
			sh(
				`rm -rf ${WORK} ${RUN} && mkdir -p ${WORK}/install/tools ${WORK}/driver ${RUN}`,
			);
			for (const d of [
				"tools/system-move",
				"tools/state-lock",
				"preboot",
				"state-lock",
			]) {
				sh(`mkdir -p ${INSTALL}/${d}`);
				cp(`${join(root, "install", d)}/.`, `${INSTALL}/${d}`);
			}
			cp(join(root, "tests/integration-real/system-move-driver.sh"), DRIVER);
			sh(`mkdir -p ${WORK}/driver/system-move-shims`);
			cp(
				`${join(root, "tests/integration-real/system-move-shims")}/.`,
				`${WORK}/driver/system-move-shims`,
			);
			sh(`chmod +x ${DRIVER} ${WORK}/driver/system-move-shims/*`);
			// the old disk has a partition table, like every real one (the record names it by serial and table id)
			old = loopDisk("old", GIB);
			sh(`printf 'label: gpt\\n,512M\\n' | sfdisk --quiet ${old}`);
		}, 20 * MINUTES);

		afterAll(() => {
			run([
				"bash",
				"-c",
				[
					"umount -R /run/neo-move-it/*/mnt/neo-move/root 2>/dev/null",
					"umount /var/tmp/neo-move-it/check 2>/dev/null",
					// the tmpfs of the recovery key, which stays until the cut-over (not run here): mounted, it cannot be removed below
					"umount /run/neo-move-it/*/run/neo-move 2>/dev/null",
					"DM_DISABLE_UDEV=1 cryptsetup close neo-move-it-holder 2>/dev/null",
					"DM_DISABLE_UDEV=1 cryptsetup close neo-move-root 2>/dev/null",
					"DM_DISABLE_UDEV=1 cryptsetup close neo-move-it-check 2>/dev/null",
					"true",
				].join("; "),
			]);
			for (const l of loops) run(["losetup", "-d", l]);
			run(["bash", "-c", "rm -f /dev/loop*p*"]);
			run(["rm", "-rf", WORK, RUN]);
		}, 5 * MINUTES);

		describe("plain", () => {
			let disk = "";
			let scratch = "";
			beforeAll(() => {
				disk = loopDisk("plain", 40 * GIB);
				scratch = scratchRoot("plain");
			});

			it("prepare makes ESP, /boot and the root with the layout of the plan and leaves a record", () => {
				const r = drive(
					scratch,
					"prepare",
					["--from", old, "--to", disk, "--plain"],
					[serialOf(disk)],
				);
				expect(r.status, r.out + r.err).toBe(0);
				const dump = sh(`sfdisk --dump ${disk}`);
				expect(dump).toMatch(/label: gpt/);
				const line = (n: number) =>
					dump.split("\n").find((l) => l.startsWith(`${part(disk, n)} :`)) ??
					"";
				const num = (l: string, key: string) =>
					Number(new RegExp(`${key}=\\s*(\\d+)`).exec(l)?.[1]);
				expect(num(line(1), "start")).toBe(SECTORS(1));
				expect(num(line(1), "size")).toBe(SECTORS(1024));
				expect(line(1)).toContain("C12A7328-F81F-11D2-BA4B-00A0C93EC93B");
				expect(line(1)).toContain('name="neo-efi"');
				expect(num(line(2), "start")).toBe(SECTORS(1025));
				expect(num(line(2), "size")).toBe(SECTORS(2048));
				expect(line(2)).toContain("0FC63DAF-8483-4772-8E79-3D69D8477DE4");
				expect(line(2)).toContain('name="neo-boot"');
				expect(num(line(3), "start")).toBe(SECTORS(ROOT_START_MIB));
				expect(num(line(3), "size")).toBe(SECTORS(ROOT_MIB));
				expect(line(3)).toContain('name="neo-root"');
				// the reserve: nothing after the root
				expect(
					dump.split("\n").filter((l) => l.startsWith(`${disk}p`)),
				).toHaveLength(3);
				for (const [n, fs] of [
					[1, "vfat"],
					[2, "ext4"],
					[3, "ext4"],
				] as const)
					expect(sh(`blkid -o value -s TYPE ${part(disk, n)}`).trim()).toBe(fs);
				const rec = sh(`cat ${scratch}/etc/neo/system-move.json`);
				expect(rec).toContain('"state": "preparing"');
				expect(rec).toContain('"mode": "plain"');
				expect(rec).toContain(serialOf(disk));
			});

			it("copy puts the scratch tree on the new root (as a control, the data is readable raw in plain mode)", () => {
				const r = drive(scratch, "copy", [], []);
				expect(r.status, r.out + r.err).toBe(0);
				expect(sh(`cat ${scratch}/etc/neo/system-move.json`)).toContain(
					'"state": "copied"',
				);
				sh(`mkdir -p ${WORK}/check && mount ${part(disk, 3)} ${WORK}/check`);
				try {
					expect(sh(`cat ${WORK}/check/home/user/note.txt`)).toContain(SECRET);
					expect(sh(`cat ${WORK}/check/etc/hostname`).trim()).toBe("neo-host");
				} finally {
					sh(`umount ${WORK}/check`);
				}
				// the control: the same raw scan that proves the encrypted disk clean finds the data here
				expect(rawHits(part(disk, 3), SECRET)).toBeGreaterThan(0);
			});
		});

		describe("encrypted", () => {
			let disk = "";
			let scratch = "";
			beforeAll(() => {
				disk = loopDisk("enc", 40 * GIB);
				scratch = scratchRoot("enc");
			});

			it("prepare makes a LUKS2 root with argon2id, keyslot 0 (password) and keyslot 1 (recovery key)", () => {
				const r = drive(
					scratch,
					"prepare",
					["--from", old, "--to", disk, "--encrypted"],
					[serialOf(disk), "encrypt the new disk", PW, PW],
				);
				expect(r.status, r.out + r.err).toBe(0);
				const p3 = part(disk, 3);
				expect(sh(`blkid -o value -s TYPE ${p3}`).trim()).toBe("crypto_LUKS");
				expect(sh(`cryptsetup luksDump ${p3}`)).toMatch(/Version:\s+2/);
				const meta = JSON.parse(
					sh(`cryptsetup luksDump --dump-json-metadata ${p3}`),
				);
				expect(Object.keys(meta.keyslots).sort()).toEqual(["0", "1"]);
				for (const k of ["0", "1"])
					expect(meta.keyslots[k].kdf.type).toBe("argon2id");
				// the password opens keyslot 0, a wrong one nothing
				const test = (slot: number, secret: string) =>
					withInput(
						[
							"cryptsetup",
							"open",
							"--test-passphrase",
							"--key-slot",
							String(slot),
							"--key-file=-",
							p3,
						],
						secret,
					).status;
				expect(test(0, PW)).toBe(0);
				expect(test(0, "not the password")).not.toBe(0);
				// the recovery key (kept on the tmpfs until the cut-over) opens keyslot 1 and not keyslot 0
				const key = sh(`cat ${scratch}/run/neo-move/recovery-key`)
					.trim()
					.replace(/-/g, "");
				expect(key).toHaveLength(56);
				expect(
					sh(`stat -c %a ${scratch}/run/neo-move/recovery-key`).trim(),
				).toBe("600");
				expect(test(1, key)).toBe(0);
				expect(test(0, key)).not.toBe(0);
				// the recovery key was never written anywhere else on the new disk's readable parts
				expect(rawHits(part(disk, 1), key)).toBe(0);
				expect(rawHits(part(disk, 2), key)).toBe(0);
			});

			it("copy: the canary and the data are absent from the readable parts and from the raw root, present through the mapping", () => {
				const r = drive(scratch, "copy", [], [PW]);
				expect(r.status, r.out + r.err).toBe(0);
				const canary = sh(`cat ${scratch}/var/lib/neo-move/canary`).trim();
				expect(canary).toMatch(/^neo-move-canary-[0-9a-f]{48}$/);
				for (const n of [1, 2, 3])
					expect(
						rawHits(part(disk, n), canary, SECRET),
						`canary or secret on p${n}`,
					).toBe(0);
				// the volume is closed again after the copy
				expect(
					run(["test", "-e", "/dev/mapper/neo-move-root"]).status,
				).not.toBe(0);
				// through the mapping everything is there
				const open = withInput(
					[
						"env",
						"DM_DISABLE_UDEV=1",
						"cryptsetup",
						"open",
						"--key-file=-",
						part(disk, 3),
						"neo-move-it-check",
					],
					PW,
				);
				expect(open.status, open.err).toBe(0);
				sh(
					`mkdir -p ${WORK}/check && mount /dev/mapper/neo-move-it-check ${WORK}/check`,
				);
				try {
					expect(sh(`cat ${WORK}/check/var/lib/neo-move/canary`).trim()).toBe(
						canary,
					);
					expect(sh(`cat ${WORK}/check/home/user/note.txt`)).toContain(SECRET);
					expect(sh(`cat ${WORK}/check/etc/neo/neo.env`)).toContain(SECRET);
					expect(
						sh(`cat ${WORK}/check/var/lib/docker/volumes/x/_data/db`),
					).toContain(SECRET);
					// /boot is its own partition (p2): it holds the source's /boot
					sh(`mount ${part(disk, 2)} ${WORK}/check/boot`);
					try {
						expect(sh(`ls ${WORK}/check/boot`)).toContain("vmlinuz-6.12.0");
					} finally {
						sh(`umount ${WORK}/check/boot`);
					}
				} finally {
					sh(
						`umount ${WORK}/check; DM_DISABLE_UDEV=1 cryptsetup close neo-move-it-check`,
					);
				}
				expect(sh(`cat ${scratch}/etc/neo/system-move.json`)).toContain(
					'"state": "copied"',
				);
			});
		});

		describe("refusals", () => {
			// the driver gives a loop disk's own lsblk row as `disk`: this shows that what sits on the disk still comes through
			it("the question before the first write: an empty disk is free, one with a mapping on it is held", () => {
				const disk = loopDisk("held", GIB);
				const scratch = scratchRoot("held");
				const inUse = () => {
					const r = drive(scratch, "in-use", ["--to", disk], []);
					expect(r.status, r.out + r.err).toBe(0);
					return r.out.trim();
				};
				expect(inUse()).toBe("");
				sh(
					`DM_DISABLE_UDEV=1 cryptsetup open --type plain --cipher aes-xts-plain64 --key-size 512 --key-file=/dev/urandom ${disk} neo-move-it-holder`,
				);
				try {
					expect(inUse()).toBe(
						`something holds ${disk} (a device-mapper or RAID device on it: crypt)`,
					);
				} finally {
					sh("DM_DISABLE_UDEV=1 cryptsetup close neo-move-it-holder");
				}
			});

			it("prepare refuses a disk that has an ext4 file system on it and changes nothing", () => {
				const disk = loopDisk("ext4", GIB);
				sh(`mkfs.ext4 -q -L precious ${disk}`);
				const scratch = scratchRoot("refuse");
				const r = drive(
					scratch,
					"prepare",
					["--from", old, "--to", disk, "--plain"],
					[serialOf(disk)],
				);
				expect(r.status).toBe(1);
				expect(r.out + r.err).toContain("holds data");
				expect(sh(`blkid -o value -s TYPE ${disk}`).trim()).toBe("ext4");
				expect(sh(`blkid -o value -s LABEL ${disk}`).trim()).toBe("precious");
				expect(
					run(["test", "-e", `${scratch}/etc/neo/system-move.json`]).status,
				).not.toBe(0);
			});
		});
	},
);
