import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { type Move, moveHost, NEW, OLD, PW } from "./system-move-fixture.js";

// install/tools/system-move/copy-lib.sh: `move.sh copy` (pass 1 and 1b, timings, estimate) and the invariants of the copy.

let m: Move;
afterEach(() => m?.cleanup());

const copy = (typed: string[] = []) => m.run(["copy"], typed);
const rsyncLines = () => {
	const p = join(m.h.state, "calls.rsync");
	return existsSync(p)
		? readFileSync(p, "utf8").split("\n").filter(Boolean)
		: [];
};
const rsyncArgs = () =>
	rsyncLines()
		.filter((l) => l.startsWith("rsync-args "))
		.map((l) => l.slice("rsync-args ".length));
const rsyncDsts = () =>
	rsyncLines()
		.filter((l) => l.startsWith("rsync-dst "))
		.map((l) => l.slice("rsync-dst ".length));
const dest = (rel = "") => join(m.h.root, "mnt/neo-move/root", rel);

const FILTERS =
	"--exclude=/boot/* --include=/var/lib/neo-move/ --include=/var/lib/neo-move/canary --exclude=/var/lib/neo-move/* --exclude=/etc/neo/system-move.json --exclude=/etc/neo/system-move-superseded --exclude=/mnt/neo-move --exclude=/run/neo-move";

describe("copy, plain", () => {
	test("pass 1 and pass 1b: the exact rsync arguments, the timings, the record and an unmounted target", () => {
		m = moveHost();
		m.prepare("plain");
		const r = copy();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const root = m.h.root;
		expect(rsyncArgs()).toEqual([
			`-aHAX -x --numeric-ids --sparse ${FILTERS} -- ${root}/ ${root}/mnt/neo-move/root/`,
			`-aHAX -x --numeric-ids --sparse --exclude=/efi/* -- ${root}/boot/ ${root}/mnt/neo-move/root/boot/`,
			`-aHAX -x --numeric-ids --sparse ${FILTERS} -- ${root}/ ${root}/mnt/neo-move/root/`,
			`-aHAX -x --numeric-ids --sparse --exclude=/efi/* -- ${root}/boot/ ${root}/mnt/neo-move/root/boot/`,
		]);
		// no --delete in the live passes
		expect(rsyncArgs().join("\n")).not.toContain("--delete");
		const timings = m.file("var/lib/neo-move/timings.env");
		for (const k of [
			"PASS1_S",
			"PASS1B_S",
			"MANIFEST_SRC_S",
			"MANIFEST_DST_S",
			"ROOT_KIB",
			"VMS",
			"AT",
		])
			expect(timings).toMatch(new RegExp(`^${k}=[0-9]+$`, "m"));
		expect(m.record("state")).toBe("copied");
		expect(m.record("role")).toBe("source");
		// the mounts are undone, the manifest of the live system is in the run folder
		expect(readFileSync(join(m.h.state, "mounts"), "utf8").trim()).toBe("");
		const manifest = m.file("var/lib/neo-move/manifest.live.tsv");
		expect(manifest).toMatch(/^F\t\d+\t[0-9a-f]{64}\t\/etc\/hostname$/m);
		expect(manifest).toContain("V\t/boot");
		expect(manifest).toContain("V\t/mnt/neo-move");
		expect(r.stdout).toContain("estimated downtime");
	});

	test("the mounts: root, then /boot (p2), then the ESP (p1)", () => {
		m = moveHost();
		m.prepare("plain");
		copy();
		const mounts = m.h
			.calls()
			.filter((c) => c.startsWith("mount "))
			.map((c) => c.split(" "));
		expect(mounts).toEqual([
			["mount", "/dev/nvme0n1p3", `${m.h.root}/mnt/neo-move/root`],
			["mount", "/dev/nvme0n1p2", `${m.h.root}/mnt/neo-move/root/boot`],
			["mount", "/dev/nvme0n1p1", `${m.h.root}/mnt/neo-move/root/boot/efi`],
		]);
	});

	test("what is copied and what is not: the system, /boot, the canary only in encrypted mode; never the record, the marker, the run folder, the mount or the old ESP", () => {
		m = moveHost();
		m.put("etc/neo/system-move-superseded", "x\n");
		m.prepare("plain");
		m.put("var/lib/neo-move/other", "x\n");
		copy();
		expect(existsSync(dest("etc/hostname"))).toBe(true);
		expect(existsSync(dest("home/user/note.txt"))).toBe(true);
		expect(existsSync(dest("boot/vmlinuz-6.12.0"))).toBe(true);
		expect(existsSync(dest("boot/initrd.img-6.12.0"))).toBe(true);
		// the old ESP is not copied
		expect(existsSync(dest("boot/efi/EFI"))).toBe(false);
		expect(existsSync(dest("etc/neo/system-move.json"))).toBe(false);
		expect(existsSync(dest("etc/neo/system-move-superseded"))).toBe(false);
		expect(existsSync(dest("var/lib/neo-move/other"))).toBe(false);
		expect(existsSync(dest("var/lib/neo-move/layout.env"))).toBe(false);
		expect(existsSync(dest("mnt/neo-move"))).toBe(false);
		// a plain move plants no canary
		expect(existsSync(join(m.h.root, "var/lib/neo-move/canary"))).toBe(false);
	});

	test("a swap file named in the fstab is not copied and not hashed", () => {
		m = moveHost();
		m.put("etc/fstab", `${m.file("etc/fstab")}/swapfile none swap sw 0 0\n`);
		m.put("swapfile", "stale memory\n");
		m.prepare("plain");
		copy();
		expect(rsyncArgs()[0]).toContain("--exclude=/swapfile");
		expect(existsSync(dest("swapfile"))).toBe(false);
		expect(m.file("var/lib/neo-move/manifest.live.tsv")).toContain(
			"V\t/swapfile",
		);
	});

	test("the log buffers of tailscaled are not hashed: it runs during the cut-over and writes them (QEMU G3)", () => {
		m = moveHost();
		m.put("var/lib/tailscale/tailscaled.log1.txt", "buffer\n");
		m.put("var/lib/tailscale/tailscaled.log2.txt", "buffer\n");
		m.put("var/lib/tailscale/tailscaled.state", "state\n");
		m.prepare("plain");
		const r = copy();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const manifest = m.file("var/lib/neo-move/manifest.live.tsv");
		expect(manifest).toContain("V\t/var/lib/tailscale/tailscaled.log2.txt");
		expect(manifest).not.toContain(
			"/var/lib/tailscale/tailscaled.log2.txt\t5\t",
		);
		// the state of the node is still hashed
		expect(manifest).toContain("/var/lib/tailscale/tailscaled.state");
		expect(manifest).not.toContain("V\t/var/lib/tailscale/tailscaled.state");
	});

	test("neod's own temp folder is not hashed: a scanner downloads there while neod runs and its files vanish (QEMU P1)", () => {
		m = moveHost();
		m.put("var/lib/neo/tmp/getter1/archive", "half a download\n");
		m.prepare("plain");
		const r = copy();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const manifest = m.file("var/lib/neo-move/manifest.live.tsv");
		expect(manifest).not.toContain("/var/lib/neo/tmp/getter1/archive");
		expect(manifest).toContain("V\t/var/lib/neo/tmp");
	});

	test.skipIf(process.getuid?.() === 0)(
		"a live manifest that cannot be finished warns and does not end the copy (the cut-over reads it again with everything stopped)",
		() => {
			m = moveHost();
			m.put("var/lib/neo/unreadable", "x\n");
			chmodSync(join(m.h.root, "var/lib/neo/unreadable"), 0o000);
			m.prepare("plain");
			const r = copy();
			chmodSync(join(m.h.root, "var/lib/neo/unreadable"), 0o600);
			expect(r.status, r.stdout + r.stderr).toBe(0);
			expect(r.stderr).toContain("could not be finished");
			expect(m.record("state")).toBe("copied");
		},
	);

	test("nothing is written to the old disk, and the old root only gets the run folder files", () => {
		m = moveHost();
		m.prepare("plain");
		copy();
		const bad = m
			.writes()
			.filter(
				(c) =>
					/^(sfdisk|mkfs|wipefs|blkdiscard|dd |cryptsetup luks)/.test(c) &&
					c.includes("/dev/sda"),
			);
		expect(bad).toEqual([]);
		expect(m.h.forbidden()).toEqual([]);
	});

	test("copy before prepare is refused", () => {
		m = moveHost();
		const r = copy();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("run prepare first");
		expect(rsyncArgs()).toEqual([]);
	});

	test("an unfinished prepare (the pre-record) is refused too", () => {
		m = moveHost();
		m.h.set("kill-on-mkfs.ext4", "neo-boot");
		m.run(
			["prepare", "--from", OLD, "--to", NEW, "--plain"],
			["NEOMOVE000002"],
		);
		rmSync(join(m.h.fx, "kill-on-mkfs.ext4"));
		const r = copy();
		expect(r.status).toBe(1);
		expect(r.stdout).toContain("run prepare first");
		expect(rsyncArgs()).toEqual([]);
	});

	test("the wrong disk (the serial of the new disk changed) is refused", () => {
		m = moveHost();
		m.prepare("plain");
		m.h.set("lsblk/nvme0n1.SERIAL", "NEOOTHER00009");
		const r = copy();
		expect(r.status).toBe(1);
		expect(r.stdout).toContain("not the ones of the record");
		expect(rsyncArgs()).toEqual([]);
	});

	test("a power cut in pass 1: after the boot, copy again works", () => {
		m = moveHost();
		m.prepare("plain");
		m.h.set("kill-on-rsync", "");
		const first = copy();
		expect(first.status).not.toBe(0);
		rmSync(join(m.h.fx, "kill-on-rsync"));
		m.reboot();
		const second = copy();
		expect(second.status, second.stdout + second.stderr).toBe(0);
		expect(m.record("state")).toBe("copied");
		expect(existsSync(dest("etc/hostname"))).toBe(true);
	});

	test("copy again after a finished copy works (the record stays copied)", () => {
		m = moveHost();
		m.prepare("plain");
		expect(copy().status).toBe(0);
		expect(copy().status).toBe(0);
		expect(m.record("state")).toBe("copied");
	});

	test("an rsync that fails stops the copy (exit 24, vanished files, does not)", () => {
		m = moveHost();
		m.prepare("plain");
		m.h.set("rsync-rc", "23");
		expect(copy().status).toBe(1);
		m.h.set("rsync-rc", "24");
		expect(copy().status, "exit 24 is not an error").toBe(0);
	});
});

describe("copy, encrypted", () => {
	test("the password is asked once, opens the volume, and the volume is closed again; never in an argument", () => {
		m = moveHost();
		m.prepare("encrypted");
		const before = m.h.calls().length;
		const stdinBefore = m.h.stdinCalls().length;
		const r = copy([PW]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const calls = m.h.calls().slice(before);
		const opens = calls.filter((c) => c.startsWith("cryptsetup open"));
		expect(opens).toHaveLength(1);
		expect(opens[0]).toContain("--allow-discards");
		expect(calls).toContain("cryptsetup close neo-move-root");
		for (const c of calls) expect(c).not.toContain(PW);
		expect(
			m.h
				.stdinCalls()
				.slice(stdinBefore)
				.filter((l) => l === `open-stdin ${PW}`),
		).toHaveLength(1);
		expect(
			calls.find(
				(c) => c.startsWith("mount ") && c.endsWith("/mnt/neo-move/root"),
			),
		).toBe(
			`mount ${m.h.root}/dev/mapper/neo-move-root ${m.h.root}/mnt/neo-move/root`,
		);
	});

	test("the invariant: the only rsync destinations are the mapped root and /boot (p2), and /boot gets only the source's /boot", () => {
		m = moveHost();
		m.prepare("encrypted");
		copy([PW]);
		const root = m.h.root;
		for (const d of rsyncDsts())
			expect([
				`${root}/mnt/neo-move/root/`,
				`${root}/mnt/neo-move/root/boot/`,
			]).toContain(d);
		// every rsync that goes to the boot folder reads the source's /boot
		const lines = rsyncArgs();
		for (const a of lines) {
			if (a.endsWith(`${root}/mnt/neo-move/root/boot/`))
				expect(a).toContain(`-- ${root}/boot/ `);
			else expect(a).toContain(`-- ${root}/ `);
		}
		// and nothing is copied to the ESP or outside the new root
		expect(rsyncDsts().some((d) => d.includes("boot/efi"))).toBe(false);
	});

	test("the canary is planted in the run folder, copied by rsync (the filter lets only it through), and stays out of the other files", () => {
		m = moveHost();
		m.prepare("encrypted");
		copy([PW]);
		const token = m.file("var/lib/neo-move/canary");
		expect(token).toMatch(/^neo-move-canary-[0-9a-f]{48}\n$/);
		expect(readFileSync(dest("var/lib/neo-move/canary"), "utf8")).toBe(token);
		// the same token on a second copy
		copy([PW]);
		expect(m.file("var/lib/neo-move/canary")).toBe(token);
	});

	test("a wrong password stops before anything is copied", () => {
		m = moveHost();
		m.prepare("encrypted");
		const r = copy(["not the password"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("does not open");
		expect(rsyncArgs()).toEqual([]);
		expect(m.record("state")).toBe("preparing");
	});

	test("a power cut in pass 1 leaves the volume open; after the boot, copy works again", () => {
		m = moveHost();
		m.prepare("encrypted");
		m.h.set("kill-on-rsync", "");
		expect(copy([PW]).status).not.toBe(0);
		expect(m.exists("dev/mapper/neo-move-root")).toBe(true);
		rmSync(join(m.h.fx, "kill-on-rsync"));
		m.reboot();
		const r = copy([PW]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.record("state")).toBe("copied");
	});
});

describe("the estimate", () => {
	test("VM allowance + 1.2 x pass 1b + both manifests + 300 s, as a range of -25 % / +25 %", () => {
		m = moveHost();
		m.prepare("plain");
		m.put(
			"var/lib/neo-move/timings.env",
			"PASS1_S=900\nPASS1B_S=600\nMANIFEST_SRC_S=300\nMANIFEST_DST_S=300\nROOT_KIB=1\nVMS=1\nAT=1766300000\n",
		);
		const r = m.call("move_estimate");
		expect(r.status, r.stderr).toBe(0);
		// 120 + 720 + 300 + 300 + 300 = 1740 s = 29 minutes; 1305 s .. 2175 s
		expect(r.stdout).toContain("about 29 minutes (22 to 37 minutes)");
		m.put(
			"var/lib/neo-move/timings.env",
			"PASS1_S=1\nPASS1B_S=0\nMANIFEST_SRC_S=0\nMANIFEST_DST_S=0\nROOT_KIB=1\nVMS=0\nAT=1\n",
		);
		expect(m.call("move_estimate").stdout).toContain("about 5 minutes");
	});

	test("a value that is not a number is refused", () => {
		m = moveHost();
		m.prepare("plain");
		m.put(
			"var/lib/neo-move/timings.env",
			"PASS1B_S=abc\nMANIFEST_SRC_S=0\nMANIFEST_DST_S=0\nVMS=0\n",
		);
		expect(m.call("move_estimate").status).toBe(1);
	});
});
