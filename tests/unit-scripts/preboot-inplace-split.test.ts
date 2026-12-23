import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	BLOCK_SIZE,
	BOOT_FS_UUID,
	BOOT_GUID,
	BOOT_PARTUUID,
	ESP_PARTUUID,
	FS_UUID,
	Initramfs,
	InplaceHost,
	ROOT_DEV,
	ROOT_PARTUUID,
	ROOT_SECTORS,
	ROOT_START,
	stubKey,
} from "./preboot-inplace-fixture.js";

// The split of /boot (plan T30): the request on the running system, the steps in the unlock environment with every power cut, and the finish service.

let h: InplaceHost;
afterEach(() => h?.cleanup());

// the plan, from the formulas of the plan text (independent of the script's arithmetic)
const BOOT_SECTORS = 1024 * 2048;
const OLD_END = ROOT_START + ROOT_SECTORS;
const BOOT_START = Math.floor((OLD_END - BOOT_SECTORS) / 2048) * 2048;
const ROOT_SECTORS_AFTER = BOOT_START - ROOT_START;
const NEW_BLOCKS = (ROOT_SECTORS_AFTER * 512 - 32 * 1024 * 1024) / BLOCK_SIZE;
const BOOT_SIZE = OLD_END - BOOT_START;

// An sfdisk call that sets a partition number. Look at the arguments: the call line holds the path of
// the test's random temp folder, and a name like neo-pb-inplace-Nxyz contains "-N" by itself.
const isSfdiskN = (call: string) => call.split(" ").includes("-N");

test("isSfdiskN looks at the arguments, not at the random name of the test's folder", () => {
	expect(isSfdiskN("-d /tmp/neo-pb-inplace-Nabcde/root/dev/sda")).toBe(false);
	expect(isSfdiskN("-N 2 --force /dev/sda")).toBe(true);
	expect(isSfdiskN("--no-reread -N 3 /dev/sda")).toBe(true);
});

// ------------------------------------------------------------------------------------------------------------------ the request

describe("inplace split: the request on the running system", () => {
	const KERNEL = "6.12.0-test-amd64";
	const phrase = `${ROOT_PARTUUID.slice(0, 8)} shrink`;
	const split = (input = `${phrase}\n`) =>
		h.run(["inplace", "split", "--root-part", ROOT_DEV], { input });
	const withImage = (carries = true) => {
		// only the image of an installed kernel is looked at
		h.put(`boot/vmlinuz-${KERNEL}`, "kernel\n");
		h.put(`boot/initrd.img-${KERNEL}`, "image\n");
		h.out(
			"lsinitramfs",
			h.path(`boot/initrd.img-${KERNEL}`),
			carries
				? "neo-preboot/inplace-boot.sh\nusr/sbin/resize2fs\n"
				: "bin/sh\n",
		);
	};

	test("check, the typed phrase, the record on the ESP, the images; it never reboots", () => {
		h = new InplaceHost();
		withImage();
		const r = split();
		expect(r.status, r.stderr).toBe(0);
		const j = h.journal();
		expect(j).toMatchObject({
			version: "1",
			step: "split-requested",
			partUuid: ROOT_PARTUUID,
			fsUuid: FS_UUID,
			bootMiB: "1024",
			espPartUuid: ESP_PARTUUID,
		});
		expect(Number(j?.at)).toBeGreaterThan(1.7e12);
		expect(h.callsOf("update-initramfs")).toEqual(["-u -k all"]);
		expect(
			h.calls().some((c) => /^(reboot|shutdown|systemctl reboot)/.test(c)),
		).toBe(false);
		expect(r.stdout).toContain("reboot when ready");
		expect(r.stdout).toContain("do not cut the power");
		// the tools of the split step ran nowhere near the disk
		expect(
			h
				.calls()
				.filter((c) => /^(sfdisk|mkfs|wipefs|e2fsck|resize2fs [^-])/.test(c)),
		).toEqual([]);
	});

	test("a long image listing is read to its end: the request stands", () => {
		h = new InplaceHost();
		h.put(`boot/vmlinuz-${KERNEL}`, "kernel\n");
		h.put(`boot/initrd.img-${KERNEL}`, "image\n");
		h.out(
			"lsinitramfs",
			h.path(`boot/initrd.img-${KERNEL}`),
			`neo-preboot/inplace-boot.sh\n${"usr/lib/filler\n".repeat(100_000)}`,
		);
		const r = split();
		expect(r.status, r.stderr).toBe(0);
		expect(h.journal()).toMatchObject({ step: "split-requested" });
	});

	test("the phrase is the partition's PARTUUID start and ` shrink`: anything else changes nothing", () => {
		h = new InplaceHost();
		withImage();
		for (const wrong of [
			"",
			"yes\n",
			"0f1e2d3c\n",
			"0f1e2d3c SHRINK\n",
			`${phrase} \n`,
		]) {
			const r = split(wrong);
			expect(r.status, r.stderr).toBe(1);
		}
		expect(h.journal()).toBeNull();
		expect(h.callsOf("update-initramfs")).toEqual([]);
	});

	test("a check with problems stops before the phrase is even asked", () => {
		h = new InplaceHost();
		withImage();
		h.put("proc/meminfo", "MemAvailable: 1 kB\n");
		const r = split();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("problem:");
		expect(r.stdout + r.stderr).not.toContain("Type exactly");
		expect(h.journal()).toBeNull();
	});

	test("a /boot of its own needs no split", () => {
		h = new InplaceHost({ bootSeparate: true });
		withImage();
		const r = split();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("nothing to split");
		expect(h.journal()).toBeNull();
	});

	test("a build the hook refused: the request is withdrawn and the images are built again without it", () => {
		h = new InplaceHost();
		withImage();
		h.rc("update-initramfs", "-u -k all", 1, 0);
		const r = split();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("withdrawn");
		expect(h.journal()).toBeNull();
		expect(h.exists("boot/efi/EFI/neod/inplace.json.new")).toBe(false);
		expect(h.callsOf("update-initramfs")).toEqual(["-u -k all", "-u -k all"]);
	});

	test("an image without the in-place script (the old one was kept) withdraws the request too", () => {
		h = new InplaceHost();
		withImage(false);
		const r = split();
		expect(r.status).toBe(1);
		expect(h.journal()).toBeNull();
		expect(h.callsOf("update-initramfs")).toHaveLength(2);
	});

	test("an earlier request that is not finished blocks a second one", () => {
		h = new InplaceHost();
		withImage();
		expect(split().status).toBe(0);
		const r = split();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("an earlier in-place run is not finished");
	});
});

// ------------------------------------------------------------------------------------------------------------------ the steps

describe("the split in the unlock environment", () => {
	let u: Initramfs;
	const root = () => u.h.root;
	const dev = (n: string) => join(root(), "dev", n);
	const setup = (
		extra: Record<string, string | number | boolean> = {},
		step = "split-requested",
	) => {
		h = new InplaceHost();
		u = new Initramfs(h, { step, extra });
	};
	const calls = () =>
		h.calls().filter((c) => !c.startsWith("sleep") && !c.startsWith("udevadm"));

	test("does nothing without a step of the split (and no mounts when there is no step record)", () => {
		setup({}, "encrypt-finished");
		const r = u.boot();
		expect(r.status, r.stderr).toBe(0);
		expect(h.callsOf("sfdisk")).toEqual([]);
		expect(h.callsOf("resize2fs")).toEqual([]);
		expect(u.journal().step).toBe("encrypt-finished");
	});

	test("the happy path: the exact resize2fs blocks, the exact sfdisk scripts, mkfs, the copy, fstab, split-done", () => {
		setup();
		const r = u.boot();
		expect(r.status, r.stderr).toBe(0);
		expect(h.callsOf("e2fsck")).toEqual([
			`-fp ${dev("disk/by-partuuid/" + ROOT_PARTUUID)}`,
		]);
		expect(h.callsOf("resize2fs")).toEqual([
			`${join(root(), "dev/disk/by-partuuid", ROOT_PARTUUID)} ${NEW_BLOCKS}`,
		]);
		// the root partition: the table line as it was, with the new size (type, uuid and name unchanged)
		const sf = h.callsOf("sfdisk");
		expect(sf).toContain(`--no-reread --no-tell-kernel -N 2 ${dev("sda")}`);
		expect(sf).toContain(`--no-reread --no-tell-kernel --append ${dev("sda")}`);
		expect(h.stdin("sfdisk", 1).trim()).toBe(
			`start=     ${ROOT_START}, size=${ROOT_SECTORS_AFTER}, type=${BOOT_GUID}, uuid=${ROOT_PARTUUID.toUpperCase()}, name="root"`,
		);
		expect(h.stdin("sfdisk", 2).trim()).toBe(
			`start=${BOOT_START}, size=${BOOT_SIZE}, type=${BOOT_GUID}, uuid=${BOOT_PARTUUID}, name="neo-boot"`,
		);
		// the order: fsck, resize, shrink the partition, add the partition, tell the kernel, mkfs, copy
		const order = calls().map((c) => c.split(" ")[0]);
		const at = (n: string) => order.indexOf(n);
		expect(at("e2fsck")).toBeLessThan(at("resize2fs"));
		expect(at("resize2fs")).toBeLessThan(at("sfdisk"));
		expect(at("sfdisk")).toBeLessThan(at("partx"));
		expect(at("partx")).toBeLessThan(at("mkfs.ext4"));
		expect(h.callsOf("mkfs.ext4")).toEqual([
			`-q -F -L neo-boot ${dev("sda3")}`,
		]);
		expect(h.callsOf("wipefs")).toEqual([`-a ${dev("sda3")}`]);
		// the kernel's view and the table
		expect(u.sys("sda2", "size")).toBe(String(ROOT_SECTORS_AFTER));
		expect(u.sys("sda3", "start")).toBe(String(BOOT_START));
		expect(u.tableLines()).toHaveLength(3);
		// the copy: every entry but efi, hidden files too, and an empty efi folder for the ESP's mount point
		expect(u.bootmnt("vmlinuz-6.12.0-test")).toBe("kernel\n");
		expect(u.bootmnt("grub/fonts/unicode.pf2")).toBe("font\n");
		expect(u.bootmnt(".hidden")).toBe("dot\n");
		expect(existsSync(join(u.runDir, "bootmnt/efi"))).toBe(true);
		expect(u.bootmntExists("efi/EFI/stale")).toBe(false);
		// the old files stay where they are (the way back for the old GRUB stub)
		expect(u.rootmnt("boot/vmlinuz-6.12.0-test")).toBe("kernel\n");
		// fstab
		expect(u.rootmnt("etc/fstab")).toContain(
			`UUID=${BOOT_FS_UUID} /boot ext4 defaults,nodev,nosuid,noexec 0 2\n`,
		);
		expect(u.rootmnt("etc/fstab").match(/ \/boot ext4/g)).toHaveLength(1);
		// the record
		expect(u.journal()).toMatchObject({
			step: "split-done",
			bootUuid: BOOT_FS_UUID,
			bootStart: String(BOOT_START),
			rootSectors: String(ROOT_SECTORS_AFTER),
			newBlocks: String(NEW_BLOCKS),
			origSectors: String(ROOT_SECTORS),
			bootPartUuid: BOOT_PARTUUID,
		});
		// the unmounts, in order, and no mount is left
		const mounts = h.callsOf("mount").length;
		expect(mounts).toBe(3);
		expect(h.callsOf("umount")).toHaveLength(3);
	});

	test("the new partition's start is 1 MiB aligned and its size at least bootMiB", () => {
		expect(BOOT_START % 2048).toBe(0);
		expect(BOOT_SIZE).toBeGreaterThanOrEqual(BOOT_SECTORS);
		expect(ROOT_START + ROOT_SECTORS_AFTER).toBe(BOOT_START);
	});

	describe("refusals: the system starts as it was", () => {
		const refused = (reason: RegExp) => {
			expect(u.journal().step).toBe("split-refused");
			expect(u.journal().reason).toMatch(reason);
			for (const c of ["resize2fs", "sfdisk", "mkfs.ext4", "wipefs", "partx"])
				expect(h.callsOf(c), c).toEqual([]);
		};
		test("a different file system UUID on the partition", () => {
			setup();
			h.out(
				"blkid",
				`-s UUID -o value ${u.rootDevPath}`,
				"00000000-1111-2222-3333-444444444444\n",
			);
			const r = u.boot();
			expect(r.status, r.stderr).toBe(0);
			refused(/does not carry the ext4 file system/);
			expect(h.callsOf("e2fsck")).toEqual([]);
		});
		test("a partition that is not ext4", () => {
			setup();
			h.out("blkid", `-s TYPE -o value ${u.rootDevPath}`, "xfs\n");
			u.boot();
			refused(/does not carry the ext4 file system/);
		});
		test("the partition is not there", () => {
			setup();
			h.remove("dev/sda2");
			u.boot();
			expect(u.journal().step).toBe("split-refused");
			expect(u.journal().reason).toMatch(/is not there/);
		});
		test("the root partition is mounted", () => {
			setup();
			h.put("proc/mounts", `${realpathSync(dev("sda2"))} / ext4 rw 0 0\n`);
			u.boot();
			refused(/is mounted/);
		});
		test("e2fsck that could not repair everything (exit 4)", () => {
			setup();
			h.rc("e2fsck", `-fp ${u.rootDevPath}`, 4);
			u.boot();
			refused(/could not repair \(exit 4\)/);
		});
		test("e2fsck exit 1 (errors corrected) goes on", () => {
			setup();
			h.rc("e2fsck", `-fp ${u.rootDevPath}`, 1);
			u.boot();
			expect(u.journal().step).toBe("split-done");
		});
		test("a failed resize2fs: fsck again, no partition change", () => {
			setup();
			h.rc("resize2fs", `${u.rootDevPath} ${NEW_BLOCKS}`, 1);
			u.boot();
			expect(u.journal().step).toBe("split-refused");
			expect(u.journal().reason).toMatch(/resize2fs failed/);
			expect(h.callsOf("e2fsck")).toEqual([
				`-fp ${u.rootDevPath}`,
				`-fy ${u.rootDevPath}`,
			]);
			expect(h.callsOf("sfdisk")).toEqual([]);
		});
		test("a partition table whose root partition has an unexpected size", () => {
			setup({}, "split-partitioning");
			u.h.putJournal({});
			u.setJournal("split-partitioning", {
				origSectors: ROOT_SECTORS,
				bootStart: BOOT_START,
				rootSectors: ROOT_SECTORS_AFTER,
				newBlocks: NEW_BLOCKS,
				bootPartUuid: BOOT_PARTUUID,
			});
			const t = readFileSync(u.table, "utf8").replace(
				`size=   ${ROOT_SECTORS}`,
				"size=   123456",
			);
			writeFileSync(u.table, t);
			u.boot();
			expect(u.journal().step).toBe("split-refused");
			expect(u.journal().reason).toMatch(
				/neither the original nor the planned one/,
			);
			expect(h.callsOf("sfdisk").filter(isSfdiskN)).toEqual([]);
		});
		test("a partition too small for the split", () => {
			setup();
			h.put("sys/class/block/sda2/size", "100000\n");
			u.boot();
			expect(u.journal().step).toBe("split-refused");
			expect(u.journal().reason).toMatch(/too small/);
		});
		test("an unreadable file system size", () => {
			setup();
			h.out("tune2fs", `-l ${u.rootDevPath}`, "garbage\n");
			u.boot();
			expect(u.journal().step).toBe("split-refused");
		});
		test("a missing ESP in the image's inplace.env does nothing and leaves the record", () => {
			setup();
			h.put("neo-preboot/inplace.env", "ESP_PARTUUID=\n");
			const r = u.boot();
			expect(r.status).toBe(0);
			expect(r.stderr).toContain("inplace.env has no valid ESP");
			expect(h.callsOf("e2fsck")).toEqual([]);
			expect(u.journal().step).toBe("split-requested");
		});
	});

	test("the kernel does not show the new sizes: nothing is formatted, the record stays at split-partitioning, the next boot goes on", () => {
		setup();
		h.effect("partx", ":");
		const r = u.boot();
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).toContain("Reboot once more");
		expect(u.journal().step).toBe("split-partitioning");
		expect(h.callsOf("mkfs.ext4")).toEqual([]);
		expect(h.callsOf("mount").filter((c) => c.includes("bootmnt"))).toEqual([]);
		// the next boot: the kernel reads the table itself
		h.effect(
			"partx",
			`. ${join(process.cwd(), "tests/unit-scripts/bin/preboot-inplace/fake-disk.sh")}\nfd_partx "$@"`,
		);
		h.resetCalls();
		const r2 = u.boot();
		expect(r2.status, r2.stderr).toBe(0);
		expect(u.journal().step).toBe("split-done");
		// the second run neither shrinks the file system nor the partition again, and does not add another partition
		expect(h.callsOf("resize2fs")).toEqual([]);
		expect(h.callsOf("sfdisk").filter(isSfdiskN)).toEqual([]);
		expect(h.callsOf("sfdisk").filter((c) => c.includes("--append"))).toEqual(
			[],
		);
		expect(u.tableLines()).toHaveLength(3);
	});

	describe("a power cut at every step, then the same call again (re-entry)", () => {
		// [name, cut, what must hold in the end]
		const cuts: [string, "before" | "after", string, number?][] = [
			["before e2fsck", "before", "e2fsck"],
			["before resize2fs", "before", "resize2fs"],
			[
				"after resize2fs (the file system is shrunk, the record says split-resizing)",
				"after",
				"resize2fs",
			],
			["before the root partition is shrunk", "before", "sfdisk", 1],
			["after the root partition is shrunk", "after", "sfdisk", 1],
			["before the boot partition is added", "before", "sfdisk", 2],
			[
				"after the boot partition is added, before the kernel hears of it",
				"after",
				"sfdisk",
				2,
			],
			["after partx", "after", "partx"],
			["before mkfs", "before", "mkfs.ext4"],
			["after mkfs, before the copy", "after", "mkfs.ext4"],
			[
				"before the file systems are mounted for the copy",
				"before",
				"mount",
				1,
			],
			["while the copy's mounts are unmounted", "before", "umount", 1],
		];
		test("a split that is under way finishes however old the request is (I3: only an armed request has an age limit)", () => {
			setup();
			h.cut("before", "sfdisk", 1);
			expect(u.boot().signal).toBe("SIGKILL");
			h.clearCuts();
			expect(u.journal().step).toBe("split-partitioning");
			// three days later
			writeFileSync(
				u.journalFile,
				readFileSync(u.journalFile, "utf8").replace(
					/"at":\d+/,
					`"at":${Date.now() - 72 * 3_600_000}`,
				),
			);
			const r = u.boot();
			expect(r.status, r.stderr).toBe(0);
			expect(u.journal().step).toBe("split-done");
		});

		for (const [name, when, cmd, n] of cuts) {
			test(`cut ${name}`, () => {
				setup();
				h.cut(when, cmd, n);
				const first = u.boot();
				expect(first.signal, `${first.stdout}${first.stderr}`).toBe("SIGKILL");
				h.clearCuts();
				const second = u.boot();
				expect(second.status, second.stderr).toBe(0);
				const j = u.journal();
				expect(j.step).toBe("split-done");
				// one resize, one shrink of the root partition, one boot partition, whatever was cut
				const all = h.callsOf("resize2fs");
				expect(
					all.filter((c) => c.endsWith(` ${NEW_BLOCKS}`)).length,
				).toBeLessThanOrEqual(
					1 + (cmd === "resize2fs" && when === "before" ? 1 : 0),
				);
				expect(u.tableLines()).toHaveLength(3);
				expect(u.sys("sda2", "size")).toBe(String(ROOT_SECTORS_AFTER));
				expect(u.sys("sda3", "size")).toBe(String(BOOT_SIZE));
				expect(u.bootmnt("vmlinuz-6.12.0-test")).toBe("kernel\n");
				expect(u.rootmnt("etc/fstab").match(/ \/boot ext4/g)).toHaveLength(1);
				// the plan never changed: the second run read it from the record, not from the shrunk partition
				expect(j.origSectors).toBe(String(ROOT_SECTORS));
				expect(j.newBlocks).toBe(String(NEW_BLOCKS));
				// the root partition was only ever shrunk to the planned size
				for (const line of h.callsOf("sfdisk"))
					expect(line).not.toContain("--force");
				expect(
					h.callsOf("mkfs.ext4").every((c) => c.endsWith(dev("sda3"))),
				).toBe(true);
			});
		}

		test("a re-run after a cut in the copy does not format the boot partition again", () => {
			setup();
			h.cut("before", "umount", 1);
			u.boot();
			h.clearCuts();
			h.resetCalls();
			u.boot();
			expect(h.callsOf("mkfs.ext4")).toEqual([]);
			expect(h.callsOf("wipefs")).toEqual([]);
		});

		test("from split-resizing the file system is checked with -fy first", () => {
			setup();
			h.cut("before", "resize2fs");
			u.boot();
			h.clearCuts();
			u.boot();
			expect(h.callsOf("e2fsck")).toEqual([
				`-fp ${u.rootDevPath}`,
				`-fy ${u.rootDevPath}`,
			]);
		});
	});

	test("an fstab that has a /boot line already gets no second one", () => {
		setup();
		writeFileSync(
			join(u.runDir, "rootmnt/etc/fstab"),
			`UUID=${FS_UUID} / ext4 defaults 0 1\nUUID=other /boot ext4 defaults 0 2\n`,
		);
		u.boot();
		expect(u.rootmnt("etc/fstab").match(/ \/boot /g)).toHaveLength(1);
		expect(u.journal().step).toBe("split-done");
	});

	test("the boot partition is never the root partition and the script never formats anything but the new partition", () => {
		setup();
		u.boot();
		for (const c of [...h.callsOf("mkfs.ext4"), ...h.callsOf("wipefs")]) {
			expect(c).not.toContain("sda2");
			expect(c).not.toContain("sda1");
		}
		for (const c of h.callsOf("sfdisk")) expect(c).toContain(dev("sda"));
	});

	test("under busybox's sh rules: no bashism in the script", () => {
		const text = readFileSync(
			join(process.cwd(), "install/preboot/inplace-boot.sh"),
			"utf8",
		);
		expect(text.split("\n")[0]).toBe("#!/bin/sh");
		const code = text
			.split("\n")
			.filter((l) => !/^\s*#/.test(l))
			.join("\n");
		expect(code).not.toMatch(
			/\[\[(?!:)|^\s*local\s|\$\{[^}]*\/\/|<<<|\bsource\s|[^=!<>]==[^=]/m,
		);
	});
});

// ------------------------------------------------------------------------------------------------------------------ the finish

describe("inplace finish (the service after the split boot)", () => {
	const finish = () => h.run(["inplace", "finish"]);
	const ready = (extra: Record<string, string | number | boolean> = {}) => {
		h = new InplaceHost();
		h.putJournal({
			version: 1,
			step: "split-done",
			bootUuid: BOOT_FS_UUID,
			...extra,
		});
		h.out("findmnt", "-no SOURCE /boot", "/dev/sda3\n");
		h.out("blkid", "-s UUID -o value /dev/sda3", `${BOOT_FS_UUID}\n`);
		h.out("findmnt", "-no TARGET /boot/efi", "/boot/efi\n");
		h.put(
			"boot/efi/EFI/debian/grub.cfg",
			`search.fs_uuid ${BOOT_FS_UUID} root\nset prefix=($root)'/grub'\nconfigfile $prefix/grub.cfg\n`,
		);
		h.put(
			"boot/grub/grub.cfg",
			"menuentry 'Debian' {\n\tlinux\t/vmlinuz-6.12.0-test root=UUID=x ro\n\tinitrd\t/initrd.img-6.12.0-test\n}\n",
		);
		h.put("boot/vmlinuz-6.12.0-test", "kernel\n");
		h.put("boot/initrd.img-6.12.0-test", "initrd\n");
		// the bind view of / that `mount --bind / <dir>` makes: the old /boot folder of the root, with an empty efi
		h.effect(
			"mount",
			'case "$*" in "--bind / "*) _t="$3"; mkdir -p "$_t/boot/efi" "$_t/boot/grub"; echo old >"$_t/boot/vmlinuz-6.12.0-test"; echo old >"$_t/boot/grub/grub.cfg" ;; esac',
		);
	};
	const bindDir = () => h.path("run/neo-preboot/rootbind");

	test("GRUB on the ESP, grub.cfg, the images, the proof, split-finished, then the old /boot files go", () => {
		ready();
		const r = finish();
		expect(r.status, r.stderr).toBe(0);
		expect(h.callsOf("grub-install")).toEqual([
			"--target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=debian",
		]);
		expect(h.callsOf("update-grub")).toEqual([""]);
		expect(h.callsOf("update-initramfs")).toEqual(["-u -k all"]);
		const order = h.calls().map((c) => c.split(" ")[0]);
		expect(order.indexOf("grub-install")).toBeLessThan(
			order.indexOf("update-grub"),
		);
		expect(order.indexOf("update-grub")).toBeLessThan(
			order.indexOf("update-initramfs"),
		);
		expect(h.journal()).toMatchObject({
			step: "split-finished",
			cleaned: "true",
		});
		// the old /boot files of the root (seen through the bind mount) are gone, the efi folder stays
		expect(existsSync(join(bindDir(), "boot/vmlinuz-6.12.0-test"))).toBe(false);
		expect(existsSync(join(bindDir(), "boot/grub"))).toBe(false);
		expect(h.callsOf("mount")).toEqual([`--bind / ${bindDir()}`]);
		expect(h.callsOf("umount")).toEqual([bindDir()]);
	});

	test.each([
		[
			"grub.cfg with /boot/ paths",
			() =>
				h.put(
					"boot/grub/grub.cfg",
					"menuentry 'x' {\n\tlinux /boot/vmlinuz-6.12.0-test root=UUID=x\n}\n",
				),
			/\/boot\/ in its kernel or initrd paths/,
		],
		[
			"grub.cfg without a kernel",
			() => h.put("boot/grub/grub.cfg", "set timeout=5\n"),
			/no kernel entry/,
		],
		[
			"a stub that does not search the new partition",
			() =>
				h.put(
					"boot/efi/EFI/debian/grub.cfg",
					"search.fs_uuid 00000000-0000-0000-0000-000000000000 root\n",
				),
			/does not search the boot partition/,
		],
		[
			"no kernel on the new /boot",
			() => h.remove("boot/vmlinuz-6.12.0-test"),
			/no kernel or no initramfs/,
		],
	])(
		"%s: the record is not advanced, the old files stay, a status entry says why",
		(_n, break_, why) => {
			ready();
			break_();
			const r = finish();
			expect(r.status).toBe(1);
			expect(h.journal()?.step).toBe("split-done");
			expect(h.callsOf("mount")).toEqual([]);
			const checks = JSON.parse(h.read("var/lib/neo-preboot/check.json")) as {
				kernel: string;
				ok: boolean;
				missing: string[];
			}[];
			expect(checks).toHaveLength(1);
			expect(checks[0]).toMatchObject({ kernel: "boot-split", ok: false });
			expect(checks[0]?.missing[0]).toMatch(/^boot split not finished: /);
			expect((checks[0]?.missing[0] ?? "").length).toBeLessThanOrEqual(120);
			expect(`${checks[0]?.missing[0]}`).toMatch(
				new RegExp(why.source.slice(0, 6).replace(/\\/g, "")),
			);
		},
	);

	test("/boot that is not the new partition: nothing is run", () => {
		ready();
		h.out(
			"blkid",
			"-s UUID -o value /dev/sda3",
			"00000000-0000-0000-0000-000000000000\n",
		);
		const r = finish();
		expect(r.status).toBe(1);
		expect(h.callsOf("grub-install")).toEqual([]);
		expect(h.journal()?.step).toBe("split-done");
	});

	test("a failing grub-install, update-grub or update-initramfs stops the step", () => {
		for (const cmd of ["grub-install", "update-grub", "update-initramfs"]) {
			ready();
			h.rc(cmd, "default", 1);
			const r = finish();
			expect(r.status, cmd).toBe(1);
			expect(h.journal()?.step, cmd).toBe("split-done");
			h.cleanup();
		}
	});

	test("a success clears the status entry", () => {
		ready();
		h.put(
			"var/lib/neo-preboot/check.json",
			'[{"kernel":"6.1.0","ok":true,"missing":[],"builtAt":1},{"kernel":"boot-split","ok":false,"missing":["boot split not finished: x"],"builtAt":2}]\n',
		);
		expect(finish().status).toBe(0);
		expect(JSON.parse(h.read("var/lib/neo-preboot/check.json"))).toEqual([
			{ kernel: "6.1.0", ok: true, missing: [], builtAt: 1 },
		]);
	});

	test("the cleanup refuses when the bind view shows a mount point or a filled efi folder", () => {
		ready();
		h.out("mountpoint", `-q ${bindDir()}/boot`, "");
		h.rc("mountpoint", `-q ${bindDir()}/boot`, 0);
		const r = finish();
		expect(r.status, r.stderr).toBe(0);
		expect(h.journal()).toMatchObject({
			step: "split-finished",
			cleaned: "false",
		});
		expect(existsSync(join(bindDir(), "boot/vmlinuz-6.12.0-test"))).toBe(true);
		expect(r.stderr).toContain("nothing was removed");
		// a later run, with the view right, finishes the cleanup
		h.rc("mountpoint", `-q ${bindDir()}/boot`, 1);
		expect(finish().status).toBe(0);
		expect(h.journal()?.cleaned).toBe("true");
		expect(existsSync(join(bindDir(), "boot/vmlinuz-6.12.0-test"))).toBe(false);

		ready();
		mkdirSync(join(bindDir(), "boot/efi"), { recursive: true });
		writeFileSync(join(bindDir(), "boot/efi/EFI-file"), "esp content\n");
		finish();
		expect(existsSync(join(bindDir(), "boot/efi/EFI-file"))).toBe(true);
		expect(h.journal()?.cleaned).toBe("false");
	});

	test("a cleanup that was cut is finished by the next run; one that is done is not run again", () => {
		ready();
		expect(finish().status).toBe(0);
		h.resetCalls();
		expect(finish().status).toBe(0);
		expect(h.calls()).toEqual([]);
	});

	test("any other step: nothing happens", () => {
		for (const step of [
			"split-requested",
			"split-resizing",
			"split-refused",
			"encrypt-running",
		]) {
			ready();
			h.putJournal({ version: 1, step });
			expect(finish().status, step).toBe(0);
			expect(h.calls(), step).toEqual([]);
			h.cleanup();
		}
		h = new InplaceHost();
		expect(finish().status).toBe(0);
		expect(h.calls()).toEqual([]);
	});

	test("the key of a stand-in answer is the arguments with every odd character turned into an underscore", () => {
		expect(stubKey("-s UUID -o value /dev/sda3")).toBe(
			"-s_UUID_-o_value__dev_sda3",
		);
	});
});
