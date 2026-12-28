import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { neoDb } from "./conversion-visit.js";
import { type Move, moveHost, NEW, OLD } from "./system-move-fixture.js";

// install/tools/system-move/cutover.sh: stop, the final copy, verify, the records and the hold-back of the old root. The boot chain and the encrypted
// part have their own suites (system-move-boot, system-move-cutover-encrypted).

// a cut-over runs the real scripts several times (a few seconds each); a loaded machine needs room
vi.setConfig({ testTimeout: 120_000 });

let m: Move;
afterEach(() => m?.cleanup());

const PHRASE = "stop neod and move";
const cut = (typed: string[] = [PHRASE]) => m.run(["cutover"], typed);
const ready = () => {
	m = moveHost();
	m.prepare("plain");
	const r = m.run(["copy"]);
	expect(r.status, r.stdout + r.stderr).toBe(0);
};
/** the boot after a power cut: the mounts are gone, the old system starts its services as before */
const boot = () => {
	m.reboot();
	m.h.set("active", "docker.service\nneo.service\n");
};
const stateRead = (name: string) => readFileSync(join(m.h.state, name), "utf8");
const newRoot = (rel: string) => join(m.h.root, "mnt/neo-move/root", rel);
const callsAfter = (n: number) => m.h.calls().slice(n);

describe("cutover, the happy path", () => {
	test("stops the services, copies with --delete, verifies, writes both records and holds the old root back", () => {
		ready();
		m.h.set("vms", "vm-one\n");
		m.h.set("compose-projects", "web\nmail\n");
		const before = m.h.calls().length;
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const calls = callsAfter(before);
		const idx = (c: string) => calls.findIndex((x) => x.startsWith(c));
		// the order: VMs, units last first, rsync --delete, umount/mount (reopen), the verify's checksum dry run
		const shutdown = idx("virsh shutdown vm-one");
		const stopNeo = idx("systemctl stop -- neo.service");
		const stopDocker = idx("systemctl stop -- docker.service");
		expect(shutdown).toBeGreaterThan(-1);
		expect(stopNeo).toBeGreaterThan(shutdown);
		expect(stopDocker).toBeGreaterThan(stopNeo);
		const rs = stateRead("calls.rsync")
			.split("\n")
			.filter((l) => l.startsWith("rsync-args "));
		const finalPass = rs.filter(
			(l) => l.includes(" --delete ") && !l.includes(" -n "),
		);
		expect(finalPass).toHaveLength(2);
		expect(finalPass[0]).toContain(
			`-- ${m.h.root}/ ${m.h.root}/mnt/neo-move/root/`,
		);
		expect(finalPass[1]).toContain(
			`-- ${m.h.root}/boot/ ${m.h.root}/mnt/neo-move/root/boot/`,
		);
		// the checksummed dry run is for /boot only (I7: the root is verified by the manifest), and it keeps to the copied file system like the copy (C1)
		const dry = rs.filter((l) => l.includes(" -n "));
		expect(dry).toHaveLength(1);
		expect(dry[0]).toContain("-aHAX -x --numeric-ids --sparse -n --checksum");
		expect(dry[0]).toContain("--delete --itemize-changes");
		expect(dry[0]).toContain("--exclude=/efi ");
		expect(dry[0]).toContain(
			`-- ${m.h.root}/boot/ ${m.h.root}/mnt/neo-move/root/boot/`,
		);
		// the manifest of the stopped system is in the run folder
		expect(m.exists("var/lib/neo-move/manifest.final.tsv")).toBe(true);
		// what ran is recorded for `finish`
		expect(m.file("var/lib/neo-move/running.env")).toBe(
			"VMS=vm-one\nPROJECTS=mail,web\n",
		);
		expect(readFileSync(newRoot("var/lib/neo-move/running.env"), "utf8")).toBe(
			"VMS=vm-one\nPROJECTS=mail,web\n",
		);
		// the services stay stopped: nothing starts them again
		expect(calls.some((c) => c.startsWith("systemctl start"))).toBe(false);
		// the records
		expect(m.record("role")).toBe("source");
		expect(m.record("state")).toBe("superseded");
		expect(m.record("cutoverAt")).toMatch(/^\d{13}$/);
		const target = readFileSync(newRoot("etc/neo/system-move.json"), "utf8");
		expect(target).toContain('"role": "target"');
		expect(target).toContain('"state": "trial"');
		expect(target).toContain('"serial": "NEOMOVE000002"');
		// the hold-back: the marker, drop-ins for the installed units only; ssh and tailscaled are not held
		expect(m.exists("etc/neo/system-move-superseded")).toBe(true);
		for (const u of ["docker.service", "neo.service"]) {
			const d = m.file(`etc/systemd/system/${u}.d/59-neo-system-move.conf`);
			expect(d).toContain(
				"ConditionPathExists=!/etc/neo/system-move-superseded",
			);
		}
		expect(m.exists("etc/systemd/system/neo-helper.service.d")).toBe(false);
		expect(m.exists("etc/systemd/system/ssh.service.d")).toBe(false);
		expect(m.exists("etc/systemd/system/tailscaled.service.d")).toBe(false);
		// and the next boot of the old disk says what to do
		const st = m.run(["status"]);
		expect(st.stdout).toContain("move.sh boot-new");
		expect(r.stdout).toContain("next: reboot");
	});

	test("protects the empty mount folders of data disks on the new disk, after the last copy was verified", () => {
		ready();
		for (const n of [1, 2, 3])
			mkdirSync(join(m.h.root, "srv/disks", `disk${n}`), { recursive: true });
		writeFileSync(join(m.h.root, "srv/disks/disk3/stray.txt"), "mine");
		const before = m.h.calls().length;
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const calls = callsAfter(before);
		const flags = calls.filter((c) => c.startsWith("chattr"));
		expect(flags).toEqual([
			`chattr +i -- ${newRoot("srv/disks/disk1")}`,
			`chattr +i -- ${newRoot("srv/disks/disk2")}`,
		]);
		expect(calls.indexOf(flags[0] ?? "")).toBeGreaterThan(
			calls.findLastIndex((c) => c.startsWith("rsync")),
		);
	});

	test("goes on, with a warning, where the folders cannot be protected", () => {
		ready();
		mkdirSync(join(m.h.root, "srv/disks/disk1"), { recursive: true });
		m.h.set("chattr-rc", "1");
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout + r.stderr).toContain(
			"/srv/disks/disk1 on the new disk could not be protected",
		);
	});

	test("the typed phrase lists the VMs and the units, and names both disks", () => {
		ready();
		m.h.set("vms", "vm-one\n");
		const r = cut(["no"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("vm-one");
		expect(r.stderr).toContain("neo.service docker.service");
		expect(r.stderr).toContain(`${NEW} (serial NEOMOVE000002)`);
		expect(r.stderr).toContain(`${OLD} (serial NEOSSD000001)`);
	});

	test("a wrong phrase stops nothing", () => {
		ready();
		const before = m.h.calls().length;
		const r = cut(["go"]);
		expect(r.status).toBe(1);
		expect(
			callsAfter(before).filter((c) =>
				/^(systemctl stop|virsh shutdown|rsync)/.test(c),
			),
		).toEqual([]);
		expect(m.record("state")).toBe("copied");
	});
});

describe("cutover, refusals before anything is stopped", () => {
	const nothingStopped = (before: number) =>
		expect(
			callsAfter(before).filter((c) =>
				/^(systemctl stop|virsh shutdown|rsync)/.test(c),
			),
		).toEqual([]);

	test("a stack without a recent backup is a problem now", () => {
		ready();
		neoDb(join(m.h.root, "var/lib/neo/neo.db"), { stackBackupAt: null });
		const before = m.h.calls().length;
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stdout).toContain("no successful backup");
		nothingStopped(before);
	});

	test("a running neod job refuses", () => {
		ready();
		m.h.set("jobs", "neo-job-1.service loaded active running x\n");
		const before = m.h.calls().length;
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stdout).toContain("neod jobs are running");
		nothingStopped(before);
	});

	// review m2: the question can stay open for long, neod runs meanwhile, and a job is a unit of its own that stopping neod does not stop
	test("a job that started while the question was open refuses after the stop, and the services are started again", () => {
		ready();
		m.h.set("jobs-after-stop", "neo-job-7.service loaded active running x\n");
		const before = m.h.calls().length;
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("neo-job-7.service");
		expect(callsAfter(before).filter((c) => c.startsWith("rsync"))).toEqual([]);
		expect(callsAfter(before)).toContain("systemctl start -- neo.service");
		expect(m.record("state")).toBe("copied");
	});

	test("before a finished copy: copy first", () => {
		m = moveHost();
		m.prepare("plain");
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("needs a finished copy");
	});

	test("without a record: prepare first", () => {
		m = moveHost();
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("run prepare and copy first");
	});
});

describe("cutover, timers are still while it copies and verifies", () => {
	// QEMU proof E4 and D10: apt-listchanges.timer fired in the downtime, its service switched the timer off and rewrote /var/lib/apt, and the
	// copy no longer matched the stopped system
	const armed = () => {
		ready();
		m.h.set("active", "docker.service\nneo.service\napt-listchanges.timer\n");
		m.h.set(
			"timers",
			"apt-listchanges.timer loaded active waiting Delayed apt-listchanges\n",
		);
	};

	test("an armed timer that is not in units.list is stopped before neo and before the final copy, with the service it starts", () => {
		armed();
		const before = m.h.calls().length;
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const calls = callsAfter(before);
		const idx = (c: string) => calls.findIndex((x) => x.startsWith(c));
		const timer = idx("systemctl stop -- apt-listchanges.timer");
		expect(timer).toBeGreaterThan(-1);
		expect(timer).toBeLessThan(idx("systemctl stop -- neo.service"));
		const service = idx("systemctl stop -- apt-listchanges.service");
		expect(service).toBeGreaterThan(timer);
		expect(service).toBeLessThan(
			calls.findIndex((x) => x.startsWith("rsync ") && x.includes("--delete")),
		);
		expect(r.stdout).toContain("apt-listchanges.timer");
	});

	test("a cut-over that does not get through arms the timer again, and does not run its service", () => {
		armed();
		m.h.set("rsync-corrupt", "");
		const before = m.h.calls().length;
		expect(cut().status).toBe(1);
		const calls = callsAfter(before);
		expect(calls).toContain("systemctl start -- apt-listchanges.timer");
		expect(calls).not.toContain("systemctl start -- apt-listchanges.service");
	});
});

describe("cutover, a copy that does not verify", () => {
	test("the services are started again, no record is written, no marker, no hold-back; the old disk is unchanged", () => {
		ready();
		m.h.set("vms", "vm-one\n");
		m.h.set("rsync-corrupt", "");
		const before = m.h.calls().length;
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("the copy differs");
		const calls = callsAfter(before);
		expect(calls).toContain("systemctl start -- docker.service");
		expect(calls).toContain("systemctl start -- neo.service");
		expect(calls).toContain("virsh start vm-one");
		expect(m.record("state")).toBe("copied");
		expect(m.exists("etc/neo/system-move-superseded")).toBe(false);
		expect(existsSync(join(m.h.root, "etc/systemd/system/neo.service.d"))).toBe(
			false,
		);
		expect(existsSync(newRoot("etc/neo/system-move.json"))).toBe(false);
		// the target is unmounted again
		expect(readFileSync(join(m.h.state, "mounts"), "utf8").trim()).toBe("");
	});

	test("the checksummed dry run keeps to the copied file system: a mount below /boot is not a difference (C1)", () => {
		ready();
		// another file system below /boot: -x keeps the copy out of it, so the dry run must stay out too (without -x it lists every file as new)
		m.put("boot/extra/data", "on another file system\n");
		m.h.set("rsync-mounts", "/boot/extra\n");
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.record("state")).toBe("superseded");
		expect(existsSync(newRoot("boot/extra/data"))).toBe(false);
	});

	test("the mount point of the ESP is not compared: its permissions come from the vfat mount and cannot be set (found by the QEMU proof P1)", () => {
		ready();
		m.h.set("rsync-efi-perm", "");
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.record("state")).toBe("superseded");
	});

	test.skipIf(process.getuid?.() === 0)(
		"a manifest of the stopped system that cannot be built ends the cut-over with a clear word and starts the services again (found by the QEMU proof E4)",
		() => {
			ready();
			m.put("var/lib/neo/unreadable-now", "x\n");
			chmodSync(join(m.h.root, "var/lib/neo/unreadable-now"), 0o000);
			const r = cut();
			chmodSync(join(m.h.root, "var/lib/neo/unreadable-now"), 0o600);
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("(try 1 of 3)");
			expect(r.stderr).toContain("(try 3 of 3)");
			expect(r.stderr).toContain(
				"the manifest of the stopped system could not be built three times",
			);
			expect(r.stderr).toContain("the services are started again");
			expect(m.record("state")).toBe("copied");
		},
	);

	test("every rsync of the move, copy and verify, runs with -x (C1)", () => {
		ready();
		expect(cut().status).toBe(0);
		const rs = stateRead("calls.rsync")
			.split("\n")
			.filter((l) => l.startsWith("rsync-args "));
		expect(rs.length).toBeGreaterThanOrEqual(5);
		for (const l of rs) expect(l, l).toContain(" -x ");
	});

	test("an rsync that fails in the verify fails the verify, it is not read as 'no differences' (I1)", () => {
		ready();
		m.h.set("vms", "vm-one\n");
		// the dry run dies (an I/O error, a mount that went away): no list of differences, only a failure
		m.h.set("rsync-dry-rc", "23");
		const before = m.h.calls().length;
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("rsync failed (exit 23)");
		expect(r.stderr).toContain("the copy differs");
		const calls = callsAfter(before);
		expect(calls).toContain("systemctl start -- neo.service");
		expect(calls).toContain("virsh start vm-one");
		expect(m.record("state")).toBe("copied");
		expect(m.exists("etc/neo/system-move-superseded")).toBe(false);
	});

	test("rsync's exit 24 in the verify (a file vanished) is not a failure (I1)", () => {
		ready();
		m.h.set("rsync-dry-rc", "24");
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.record("state")).toBe("superseded");
	});

	test("a file that kept its size and time is repaired once with a full checksum", () => {
		ready();
		m.h.set("rsync-corrupt-first", "");
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(readFileSync(newRoot("etc/hostname"), "utf8")).toBe("neo-host\n");
		expect(m.record("state")).toBe("superseded");
	});
});

// SIGKILL or the OOM killer: no trap runs and no boot clears anything, so the new disk stays mounted (found by the QEMU proof G9)
describe("cutover, a run that was killed without a reboot, then cutover again", () => {
	const killed = () => {
		ready();
		m.h.set("compose-projects", "web\n");
		m.h.set("kill-on-rsync", "--delete");
		expect(cut().status).not.toBe(0);
		rmSync(join(m.h.fx, "kill-on-rsync"));
		// what the kernel shows for the mounts the killed run left behind
		m.h.set("lsblk/nvme0n1p3.MOUNTPOINT", newRoot(""));
		m.h.set("lsblk/nvme0n1p2.MOUNTPOINT", newRoot("boot"));
		m.h.set("lsblk/nvme0n1p1.MOUNTPOINT", newRoot("boot/efi"));
	};

	test("it unmounts what is left, completes, and keeps the list of what ran before the first try", () => {
		killed();
		// the stacks are down: the killed run stopped Docker
		m.h.set("compose-projects", "");
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stderr).toContain("still mounted from an earlier run");
		expect(
			readFileSync(newRoot("var/lib/neo-move/running.env"), "utf8"),
		).toContain("PROJECTS=web");
		expect(m.record("state")).toBe("superseded");
	});

	test("while another move.sh runs it changes nothing", () => {
		killed();
		m.h.set("flock-rc", "1");
		const before = m.h.calls().length;
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("still running on this host");
		expect(callsAfter(before).some((c) => c.startsWith("umount"))).toBe(false);
	});
});

describe("cutover, a power cut at each step, then cutover again", () => {
	const again = () => {
		boot();
		rmSync(join(m.h.fx, "kill-on-virsh"), { force: true });
		rmSync(join(m.h.fx, "kill-on-rsync"), { force: true });
		rmSync(join(m.h.fx, "kill-on-umount"), { force: true });
		rmSync(join(m.h.fx, "kill-on-umount-n"), { force: true });
		const st = m.run(["status"]);
		expect(st.stdout).toContain("move.sh cutover");
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.record("state")).toBe("superseded");
	};
	const untouched = () => {
		// the old disk boots normally: no marker, no drop-ins, the record still says copied
		expect(m.exists("etc/neo/system-move-superseded")).toBe(false);
		expect(existsSync(join(m.h.root, "etc/systemd/system/neo.service.d"))).toBe(
			false,
		);
		expect(m.record("state")).toBe("copied");
	};

	test("step 2: while the VMs are shut down", () => {
		ready();
		m.h.set("vms", "vm-one\n");
		m.h.set("kill-on-virsh", "shutdown");
		expect(cut().status).not.toBe(0);
		untouched();
		again();
	});

	test("step 3: in the final copy", () => {
		ready();
		m.h.set("kill-on-rsync", "--delete");
		expect(cut().status).not.toBe(0);
		untouched();
		again();
	});

	test("step 4: between the final copy and the verify (the target is closed and opened)", () => {
		ready();
		m.h.set("kill-on-umount", "boot/efi");
		m.h.set("kill-on-umount-n", "2");
		expect(cut().status).not.toBe(0);
		untouched();
		again();
	});

	test("a cut between the marker and the record: status sees the marker and says to run cutover again (m9)", () => {
		ready();
		// the old root was held back (the marker is written first), the record still says copied
		m.put("etc/neo/system-move-superseded", "held back\n");
		const st = m.run(["status"]);
		expect(st.stdout).toContain("held back");
		expect(st.stdout).toContain("move.sh cutover again");
		expect(st.stdout).not.toContain("move.sh boot-new");
	});

	test("after step 6 a cut leaves 'boot-new' as the next step", () => {
		ready();
		expect(cut().status).toBe(0);
		boot();
		const st = m.run(["status"]);
		expect(st.stdout).toContain("move.sh boot-new");
	});
});
