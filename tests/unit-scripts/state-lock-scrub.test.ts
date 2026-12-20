import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	ALL,
	afterPowerCut,
	args,
	h,
	newstate,
	nuc,
	PARTED_AFTER_MKPART,
	PARTED_BEFORE,
	PW,
	ROOT_END_BEFORE,
	ROOT_START,
	staging,
	visit,
} from "./conversion-visit.js";

// The old plaintext and the header marker (review 14, I1 and I2): convert.sh step 4 scrubs the shrunk root (e2fsck -fD, no journal, zeros over every free
// block, fstrim, the journal back), step 5 writes zeros over the whole new partition (blkdiscard -z, dd as the fallback; never a plain discard), and the
// volume gets header-backup.pending. rollback.sh puts the journal back after a stop in the scrub. install/tools/state-lock/{convert,rollback}.sh
// against the stand-ins (tests/unit-scripts/bin/conversion/stub).

afterEach(() => h?.cleanup());

const ZERO_FILE = "mnt/neo-root/.neo-zero-fill";
const journalOff = () => existsSync(join(h.fx, "journal-off"));
const at = (calls: string[], re: RegExp, from = 0) =>
	calls.findIndex((c, i) => i >= from && re.test(c));

describe("convert.sh step 4 scrubs the shrunk root (E3b review 14, I1)", () => {
	test("in the order of the review: tail, e2fsck -fD, journal off, zeros, fstrim, journal on, e2fsck; the zero file and the journal state are clean afterwards", () => {
		visit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls();
		const resize = at(calls, /^resize2fs \/dev\/sda2 64G/);
		const shrink = at(
			calls,
			/^parted ---pretend-input-tty \/dev\/sda unit B resizepart 2 /,
		);
		const tail = at(
			calls,
			/^dd if=\/dev\/zero of=\/dev\/sda2 bs=1M seek=65536 count=16 /,
		);
		const fsckD = at(calls, /^e2fsck -f -D -p \/dev\/sda2/);
		const off = at(calls, /^tune2fs -O \^has_journal \/dev\/sda2/);
		const fill = at(
			calls,
			/^dd if=\/dev\/zero of=.*\/mnt\/neo-root\/\.neo-zero-fill bs=1M/,
		);
		const trim = at(calls, /^fstrim -v .*mnt\/neo-root/, fill);
		const on = at(calls, /^tune2fs -O has_journal \/dev\/sda2/, trim);
		const fsck = at(calls, /^e2fsck -f -p \/dev\/sda2/, on);
		const mkpart = at(calls, /^parted -s \/dev\/sda unit B mkpart neo-state /);
		const sequence = [
			resize,
			shrink,
			tail,
			fsckD,
			off,
			fill,
			trim,
			on,
			fsck,
			mkpart,
		];
		for (let i = 1; i < sequence.length; i++) {
			expect(sequence[i - 1], `step ${i - 1}`).toBeGreaterThanOrEqual(0);
			expect(sequence[i], `step ${i}`).toBeGreaterThan(
				sequence[i - 1] as number,
			);
		}
		// the tail is the 16 MiB behind the 64 GiB file system, and the fill happens on the mounted root only
		expect(calls[tail]).toContain("conv=notrunc,fsync");
		expect(existsSync(nuc(".neo-zero-fill"))).toBe(false);
		expect(journalOff()).toBe(false);
		expect(h.forbidden()).toEqual([]);
		expect(r.stdout).toContain(
			"the free space of the root holds zeros, the journal is back",
		);
	});

	// E3b review 14, I1 (the QEMU raw scan found 7 blocks of old container configs): ext4 keeps up to 4096 "reserved clusters" that no write can use, not even
	// root's, so a fill that ends with ENOSPC leaves them free with their old bytes. reserved_clusters = 0 for the mount lets one pass reach every block; where the
	// kernel has no such file, the fill runs twice.
	const fillPasses = () =>
		h
			.calls()
			.filter((c) =>
				/^dd if=\/dev\/zero of=.*\/mnt\/neo-root\/\.neo-zero-fill bs=1M/.test(
					c,
				),
			);
	test("the reserved clusters of the root go to 0 before the fill, and one pass is enough", () => {
		visit();
		const resv = join(h.root, "sys/fs/ext4/sda2/reserved_clusters");
		mkdirSync(join(h.root, "sys/fs/ext4/sda2"), { recursive: true });
		writeFileSync(resv, "4096\n");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(readFileSync(resv, "utf8").trim()).toBe("0");
		expect(fillPasses()).toHaveLength(1);
		expect(r.stderr).not.toContain("reserved clusters");
	});

	// review 15, N4: a second pass for kernels without the setting was never proven (the allocator may leave the same clusters free again): the run stops
	test("without the reserved_clusters setting the run stops before anything is written to the free space, and the journal goes back", () => {
		visit();
		rmSync(join(h.root, "sys/fs/ext4/sda2/reserved_clusters"));
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(
			"does not let the reserved clusters of /dev/sda2 go to 0",
		);
		expect(r.stderr).toContain("a second pass is not proven");
		expect(r.stderr).toContain("rollback.sh");
		expect(fillPasses()).toHaveLength(0);
		expect(existsSync(nuc(".neo-zero-fill"))).toBe(false);
		expect(journalOff()).toBe(false);
		expect(h.calls().some((c) => c.includes("mkpart"))).toBe(false);
	});

	// review 15, N2: the fill goes through the page cache otherwise, and a delayed allocation that fails at writeback leaves its blocks free with old bytes
	test("the zero fill writes with O_DIRECT (oflag=direct), so that 'no space left' is exact", () => {
		visit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(fillPasses()).toHaveLength(1);
		expect(fillPasses()[0]).toContain("oflag=direct");
	});

	test("a file system that is not full after the zero fill stops the run before the file is removed, with the journal back and the file gone", () => {
		visit();
		// 200 MiB stay free after the fill (the kernel's own count): blocks that no write reached
		h.set("dd-fill-leaves-free", String(200 * 1024));
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("204800 KiB of /dev/sda2 are still free");
		expect(r.stderr).toContain("not every free block holds zeros");
		expect(existsSync(nuc(".neo-zero-fill"))).toBe(false);
		expect(journalOff()).toBe(false);
		expect(h.calls().some((c) => c.includes("mkpart"))).toBe(false);
		// only the fstrim of step 3 ran, none after the fill
		expect(h.calls().filter((c) => /^fstrim/.test(c))).toHaveLength(1);
	});

	test("a few free blocks after the fill (4096 KiB or less) are the allocator's own and do not stop the run", () => {
		visit();
		h.set("dd-fill-leaves-free", "4096");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
	});

	// review 15, N9
	test("a file system that ends behind the target stops the run before any zero is written", () => {
		visit();
		// 64 GiB + one 4 KiB block
		h.set("dumpe2fs-blocks", String(16777216 + 1));
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("larger than the target");
		expect(
			h.calls().some((c) => /^dd if=\/dev\/zero of=\/dev\/sda2/.test(c)),
		).toBe(false);
		expect(h.calls().some((c) => /^tune2fs -O/.test(c))).toBe(false);
	});

	test("a block count that cannot be read stops the run too", () => {
		visit();
		h.set("dumpe2fs-rc", "1");
		h.set("dumpe2fs-blocks", "");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("cannot read the block count");
		expect(
			h.calls().some((c) => /^dd if=\/dev\/zero of=\/dev\/sda2/.test(c)),
		).toBe(false);
	});

	test("the zero file stops on a full disk only: another dd failure stops the run, removes the file and puts the journal back", () => {
		visit();
		h.set("dd-fill-error", "dd: error writing 'x': Input/output error");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("another reason than a full disk");
		expect(r.stderr).toContain("Input/output error");
		expect(existsSync(nuc(".neo-zero-fill"))).toBe(false);
		// nothing after the scrub ran
		expect(h.calls().some((c) => c.includes("mkpart"))).toBe(false);
		expect(
			h
				.callsOf("cryptsetup")
				.some(
					(c) => c.includes("cryptsetup luksFormat") && c.includes("/dev/sda3"),
				),
		).toBe(false);
		// the cleanup put the journal back (the file system is unmounted by then)
		expect(journalOff()).toBe(false);
		expect(
			h.calls().filter((c) => /^tune2fs -O has_journal/.test(c)),
		).toHaveLength(1);
		expect(r.stderr).toContain("INSIDE THE WINDOW");
	});

	test("a dd that ends without a full disk (exit 0) is not trusted", () => {
		visit();
		h.set("dd-fill-error", "");
		h.set("dd-fill-rc", "0");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("another reason than a full disk");
		expect(journalOff()).toBe(false);
	});

	test("a journal that cannot be removed stops before anything is written to the free space", () => {
		visit();
		h.set("tune2fs-remove-rc", "1");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("could not remove the journal");
		expect(h.calls().some((c) => c.includes(".neo-zero-fill"))).toBe(false);
		// the journal was never off: nothing to put back
		expect(h.calls().some((c) => /^tune2fs -O has_journal/.test(c))).toBe(
			false,
		);
	});

	test("a tune2fs that says yes but leaves the journal is caught", () => {
		visit();
		h.set("tune2fs-keeps-journal", "");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("still has its journal");
		expect(h.calls().some((c) => c.includes(".neo-zero-fill"))).toBe(false);
	});

	test("a journal that cannot be put back after the scrub stops the run and names the rollback", () => {
		visit();
		h.set("tune2fs-add-rc", "1");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("could not be put back");
		expect(r.stderr).toContain("rollback.sh");
		expect(h.calls().some((c) => c.includes("mkpart"))).toBe(false);
		// the cleanup tried again and says what to do by hand
		expect(r.stderr).toContain("tune2fs -O has_journal /dev/sda2");
	});

	test("a failing tail zero or e2fsck -fD stops before the journal is touched", () => {
		visit();
		h.set("dd-tail-rc", "1");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(
			"could not zero the 16 MiB behind the file system",
		);
		expect(h.calls().some((c) => c.startsWith("tune2fs -O"))).toBe(false);
	});

	test("a power cut during the zero fill: the root has no journal and keeps the zero file; rollback.sh removes the file, puts the journal back and restores the state", () => {
		visit();
		// the cut comes at the sync right after the zero file was written
		h.set("kill-on-sync-if", `[ -e "$NEO_CONV_ROOT/${ZERO_FILE}" ]`);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		afterPowerCut();
		rmSync(join(h.fx, "kill-on-sync-if"));
		expect(journalOff()).toBe(true);
		expect(existsSync(nuc(".neo-zero-fill"))).toBe(true);
		const rb = h.run(
			"rollback.sh",
			[...args, "--no-state-part"],
			[PW, "rollback sda2"],
		);
		expect(rb.status, rb.stderr).toBe(0);
		expect(rb.stdout).toContain("the root has no journal");
		expect(existsSync(nuc(".neo-zero-fill"))).toBe(false);
		expect(journalOff()).toBe(false);
		// the journal goes back while the file system is not mounted: after resize2fs, before the copy back
		const calls = h.calls();
		const resize = at(calls, /^resize2fs \/dev\/sda2$/);
		const back = at(calls, /^tune2fs -O has_journal \/dev\/sda2/, resize);
		const copy = at(
			calls,
			/^rsync .*mnt\/neo-staging\/binds\/var\/lib\/neo\//,
			resize,
		);
		expect(resize).toBeGreaterThanOrEqual(0);
		expect(back).toBeGreaterThan(resize);
		expect(copy).toBeGreaterThan(back);
		expect(readFileSync(nuc("var/lib/neo/neo.db"), "utf8")).toContain(
			"database v2",
		);
	});

	test("a rollback of a root that kept its journal does not touch it", () => {
		visit();
		h.set("find-before-kill", "/var/lib/neo");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		afterPowerCut();
		rmSync(join(h.fx, "find-before-kill"));
		const rb = h.run(
			"rollback.sh",
			[...args, "--no-state-part"],
			[PW, "rollback sda2"],
		);
		expect(rb.status, rb.stderr).toBe(0);
		expect(h.calls().some((c) => /^tune2fs -O has_journal/.test(c))).toBe(
			false,
		);
	});
});

describe("convert.sh step 5 writes zeros over the new partition, not a discard (E3b review 14, I1)", () => {
	test("blkdiscard -z comes before luksFormat, and no plain discard runs", () => {
		visit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls();
		expect(calls.filter((c) => c.startsWith("blkdiscard"))).toEqual([
			"blkdiscard -z -- /dev/sda3",
		]);
		expect(at(calls, /^blkdiscard -z -- \/dev\/sda3/)).toBeLessThan(
			at(calls, /^cryptsetup luksFormat .*\/dev\/sda3/),
		);
		expect(h.forbidden()).toEqual([]);
		// the owner is told what takes the time
		expect(r.stdout).toContain("writing zeros over all of /dev/sda3");
	});

	test("where blkdiscard -z is not supported, dd writes to the end of the device, and luksFormat follows", () => {
		visit();
		h.set("blkdiscard-z-unsupported", "");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls();
		const dd = at(
			calls,
			/^dd if=\/dev\/zero of=\/dev\/sda3 bs=1M oflag=direct conv=fsync/,
		);
		expect(dd).toBeGreaterThanOrEqual(0);
		expect(dd).toBeLessThan(at(calls, /^cryptsetup luksFormat .*\/dev\/sda3/));
		expect(r.stderr).toContain("blkdiscard -z is not supported");
		expect(r.stdout).toContain("is zeroed (dd)");
	});

	test("a dd that wrote less than the partition stops before luksFormat and names the rollback", () => {
		visit();
		h.set("blkdiscard-z-unsupported", "");
		h.set("dd-device-short", "");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("dd wrote");
		expect(r.stderr).toContain("rollback.sh --state-part /dev/sda3");
		expect(
			h
				.calls()
				.some(
					(c) => c.includes("cryptsetup luksFormat") && c.includes("/dev/sda3"),
				),
		).toBe(false);
	});

	test("a dd that stops for another reason than the end of the device stops the run", () => {
		visit();
		h.set("blkdiscard-z-unsupported", "");
		h.set(
			"dd-device-error",
			"dd: error writing '/dev/sda3': Input/output error",
		);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("another reason than the end of /dev/sda3");
		expect(
			h
				.calls()
				.some(
					(c) => c.includes("cryptsetup luksFormat") && c.includes("/dev/sda3"),
				),
		).toBe(false);
	});
});

describe("the header copy is owed after the conversion (E3b review 14, I2)", () => {
	test("header-backup.pending is next to neo.db in the new volume: root-owned readable file with a timestamp, not through a link", () => {
		visit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		const f = newstate("binds/var/lib/neo/header-backup.pending");
		expect(existsSync(f)).toBe(true);
		expect(statSync(f).mode & 0o777).toBe(0o644);
		expect(readFileSync(f, "utf8")).toMatch(
			/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\n$/,
		);
		expect(r.stdout).toContain(
			"header-backup.pending is written next to neo.db",
		);
		// the manifest of the volume was verified before the marker was written: it is not in the USB copy
		expect(existsSync(staging("binds/var/lib/neo/header-backup.pending"))).toBe(
			false,
		);
		// the closing text tells about the item
		expect(r.stderr).toContain("Home shows an item until it exists");
	});

	test("a link in its place (neo's user could have put one) is replaced by a file, never followed", () => {
		visit();
		const victim = join(h.base, "victim");
		writeFileSync(victim, "keep\n");
		symlinkSync(victim, nuc("var/lib/neo/header-backup.pending"));
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		const f = newstate("binds/var/lib/neo/header-backup.pending");
		expect(lstatSync(f).isSymbolicLink()).toBe(false);
		expect(lstatSync(f).isFile()).toBe(true);
		expect(readFileSync(victim, "utf8")).toBe("keep\n");
	});
});

describe("the password reaches no argument of the new commands", () => {
	test("dd, tune2fs and blkdiscard calls hold no password and no key", () => {
		visit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		const mine = h
			.calls()
			.filter((c) => /^(dd|tune2fs|blkdiscard) /.test(c))
			.join("\n");
		expect(mine).not.toContain(PW);
	});
});

describe("ext4's orphan_file survives the scrub (review 15, N1)", () => {
	const phase1Sees = () =>
		visit({ beforePhase1: (hh) => hh.set("orphan-file", "") });
	const orphanCalls = () =>
		h.calls().filter((c) => /^tune2fs -O orphan_file/.test(c));

	test("phase 1 records the feature of the root in conversion.env, and only when the root has it", () => {
		phase1Sees();
		expect(readFileSync(staging("conversion.env"), "utf8")).toContain(
			"ROOT_ORPHAN_FILE=1",
		);
		visit();
		expect(readFileSync(staging("conversion.env"), "utf8")).toContain(
			"ROOT_ORPHAN_FILE=0",
		);
	});

	test("a conversion that keeps the feature leaves it alone", () => {
		phase1Sees();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(orphanCalls()).toEqual([]);
		expect(existsSync(join(h.fx, "orphan-file"))).toBe(true);
	});

	test("a file system that lost the feature in the scrub gets it back after the journal and before the last e2fsck", () => {
		phase1Sees();
		// tune2fs -O ^has_journal is where this stand-in drops it
		h.set("tune2fs-drops-orphan-file", "");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		const calls = h.calls();
		const journal = at(calls, /^tune2fs -O has_journal \/dev\/sda2/);
		const orphan = at(calls, /^tune2fs -O orphan_file \/dev\/sda2/, journal);
		const fsck = at(calls, /^e2fsck -f -p \/dev\/sda2/, orphan);
		expect(journal).toBeGreaterThanOrEqual(0);
		expect(orphan).toBeGreaterThan(journal);
		expect(fsck).toBeGreaterThan(orphan);
		expect(existsSync(join(h.fx, "orphan-file"))).toBe(true);
	});

	test("a root that never had the feature does not get it", () => {
		visit();
		h.set("tune2fs-drops-orphan-file", "");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(orphanCalls()).toEqual([]);
		expect(existsSync(join(h.fx, "orphan-file"))).toBe(false);
	});

	test("a power cut in the zero fill, then the rollback: the journal comes back, then orphan_file, then a last e2fsck", () => {
		phase1Sees();
		h.set("kill-on-sync-if", `[ -e "$NEO_CONV_ROOT/${ZERO_FILE}" ]`);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		afterPowerCut();
		rmSync(join(h.fx, "kill-on-sync-if"));
		expect(journalOff()).toBe(true);
		const rb = h.run(
			"rollback.sh",
			[...args, "--no-state-part"],
			[PW, "rollback sda2"],
		);
		expect(rb.status, rb.stderr).toBe(0);
		const calls = h.calls();
		const resize = at(calls, /^resize2fs \/dev\/sda2$/);
		const journal = at(calls, /^tune2fs -O has_journal \/dev\/sda2/, resize);
		const orphan = at(calls, /^tune2fs -O orphan_file \/dev\/sda2/, journal);
		const fsck = at(calls, /^e2fsck -f -p \/dev\/sda2/, orphan);
		expect(resize).toBeGreaterThanOrEqual(0);
		expect(journal).toBeGreaterThan(resize);
		expect(orphan).toBeGreaterThan(journal);
		expect(fsck).toBeGreaterThan(orphan);
		expect(existsSync(join(h.fx, "orphan-file"))).toBe(true);
		expect(journalOff()).toBe(false);
	});

	test("the same rollback on a root that had no orphan_file does not add it", () => {
		visit();
		h.set("kill-on-sync-if", `[ -e "$NEO_CONV_ROOT/${ZERO_FILE}" ]`);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		afterPowerCut();
		rmSync(join(h.fx, "kill-on-sync-if"));
		const rb = h.run(
			"rollback.sh",
			[...args, "--no-state-part"],
			[PW, "rollback sda2"],
		);
		expect(rb.status, rb.stderr).toBe(0);
		expect(orphanCalls()).toEqual([]);
	});

	test("an orphan_file that cannot be put back is a warning, not the end of the rollback", () => {
		phase1Sees();
		h.set("kill-on-sync-if", `[ -e "$NEO_CONV_ROOT/${ZERO_FILE}" ]`);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		afterPowerCut();
		rmSync(join(h.fx, "kill-on-sync-if"));
		h.set("tune2fs-orphan-rc", "1");
		const rb = h.run(
			"rollback.sh",
			[...args, "--no-state-part"],
			[PW, "rollback sda2"],
		);
		expect(rb.status, rb.stderr).toBe(0);
		expect(rb.stderr).toContain("orphan_file feature of /dev/sda2 could not");
		expect(journalOff()).toBe(false);
	});
});

describe("slack that no new partition covers is zeroed (review 15, N3)", () => {
	const MIB = 1024 * 1024;
	const diskDds = () =>
		h.calls().filter((c) => /^dd if=\/dev\/zero of=\/dev\/sda /.test(c));
	// "dd ... of=/dev/sda bs=1M seek=<MiB> count=<MiB>" or "bs=512 seek=<sector> count=<sectors>" as the byte range it covers
	const ranges = () =>
		diskDds().map((c) => {
			const bs = /bs=(1M|512)/.exec(c)?.[1] === "1M" ? MIB : 512;
			const seek = Number(/seek=(\d+)/.exec(c)?.[1]);
			const count = Number(/count=(\d+)/.exec(c)?.[1]);
			return [seek * bs, seek * bs + count * bs - 1];
		});
	/** The disk of the visit with its root ending `extra` bytes behind where the new partition will end (the old root reached further). */
	function oldRootReaching(extra: number) {
		h.set(
			"parted-print",
			[
				...PARTED_BEFORE.split("\n").slice(0, 3),
				`2:${ROOT_START}B:${ROOT_END_BEFORE + extra}B:${ROOT_END_BEFORE + extra + 1 - ROOT_START}B:ext4::;`,
			].join("\n"),
		);
	}

	test("the old root's end behind the new partition is zeroed, after mkpart and before the zeros over the new partition", () => {
		visit();
		oldRootReaching(MIB);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(ranges()).toEqual([[ROOT_END_BEFORE + 1, ROOT_END_BEFORE + MIB]]);
		const calls = h.calls();
		const mkpart = at(calls, /^parted -s \/dev\/sda unit B mkpart neo-state /);
		const slack = at(calls, /^dd if=\/dev\/zero of=\/dev\/sda /);
		const zeros = at(calls, /^blkdiscard -z -- \/dev\/sda3/);
		expect(slack).toBeGreaterThan(mkpart);
		expect(zeros).toBeGreaterThan(slack);
		expect(r.stdout).toContain("zeroing 1048576 bytes of the old root");
	});

	test("an old root that ended where the new partition ends needs no extra zeros", () => {
		visit();
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(diskDds()).toEqual([]);
	});

	test("a failing dd of the slack stops before the zeros and luksFormat, and names the rollback", () => {
		visit();
		oldRootReaching(MIB);
		h.set("dd-slack-rc", "1");
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("could not zero the slack");
		expect(r.stderr).toContain("rollback.sh --state-part /dev/sda3");
		expect(h.calls().some((c) => c.startsWith("blkdiscard"))).toBe(false);
		expect(
			h
				.calls()
				.some((c) => c.includes("luksFormat") && c.includes("/dev/sda3")),
		).toBe(false);
	});

	test("the gap that the MiB rounding leaves between the shrunk root and the new partition is zeroed, in sectors when it is no whole MiB", () => {
		visit();
		// a root that does not start on a MiB boundary: it ends 1024 bytes after one, so the new partition starts at the next MiB
		const start = ROOT_START + 1024;
		const endAfter = start + 64 * 1024 ** 3 + 16 * MIB - 1;
		const newStart = Math.ceil((endAfter + 1) / MIB) * MIB;
		const head = PARTED_BEFORE.split("\n").slice(0, 3);
		const root = (end: number) =>
			`2:${start}B:${end}B:${end + 1 - start}B:ext4::;`;
		h.set("parted-print", [...head, root(ROOT_END_BEFORE)].join("\n"));
		h.set("parted-print-after-resize", [...head, root(endAfter)].join("\n"));
		h.set(
			"parted-print-after-mkpart",
			[
				...head,
				root(endAfter),
				`3:${newStart}B:${ROOT_END_BEFORE}B:${ROOT_END_BEFORE + 1 - newStart}B::neo-state:;`,
			].join("\n"),
		);
		for (const [name, s, size] of [
			["sda2", start, endAfter + 1 - start],
			["sda3", newStart, ROOT_END_BEFORE + 1 - newStart],
		] as const) {
			writeFileSync(
				join(h.root, "sys/class/block", name, "start"),
				`${s / 512}\n`,
			);
			writeFileSync(
				join(h.root, "sys/class/block", name, "size"),
				`${size / 512}\n`,
			);
		}
		const r = h.run("convert.sh", args, ALL);
		expect(r.status, r.stderr).toBe(0);
		expect(ranges()).toEqual([[endAfter + 1, newStart - 1]]);
		expect(diskDds()[0]).toContain("bs=512");
	});

	test("a range that a partition of the table touches is never written", () => {
		visit();
		oldRootReaching(MIB);
		// the table after mkpart has another partition inside the old root's tail
		h.set(
			"parted-print-after-mkpart",
			`${PARTED_AFTER_MKPART}\n4:${ROOT_END_BEFORE + 1}B:${ROOT_END_BEFORE + MIB}B:${MIB}B::x:;`,
		);
		const r = h.run("convert.sh", args, ALL);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("touches the slack");
		expect(diskDds()).toEqual([]);
		expect(
			h
				.calls()
				.some((c) => c.includes("luksFormat") && c.includes("/dev/sda3")),
		).toBe(false);
	});
});
