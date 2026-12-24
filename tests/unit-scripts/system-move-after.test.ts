import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	type Move,
	moveHost,
	NEW,
	NEW_PARTUUID,
	NEW_SERIAL,
	OLD,
	OLD_ESP_PARTUUID,
	PW,
} from "./system-move-fixture.js";

// install/tools/system-move/after.sh: boot-new, finish and way-back, and what a power cut leaves in each.

// a cut-over runs the real scripts several times (a few seconds each); a loaded machine needs room
vi.setConfig({ testTimeout: 120_000 });

let m: Move;
afterEach(() => m?.cleanup());

const PHRASE = "stop neod and move";
const FINISH = "finish the move";
const BACK_NEW = "go back to the old disk";
const BACK_OLD = "use the old disk again";
const DAY = 86_400_000;

/** the old disk after a finished cut-over (state superseded) */
const cutOver = (mode: "plain" | "encrypted" = "plain", vms = "") => {
	m = moveHost();
	if (mode === "encrypted") {
		m.put("etc/neo/preboot/authorized_keys", "ssh-ed25519 AAAA user\n");
		m.put("etc/neo/preboot/net.env", "IFACE=eth0\nMODE=dhcp\n");
		m.put("etc/neo/unlock-tls/cert.pem", "cert\n");
		m.put("etc/neo/unlock-tls/key.pem", "key\n");
	}
	m.h.set("allow-dd", "1");
	if (vms) m.h.set("vms", vms);
	m.h.set("compose-projects", "web\n");
	m.prepare(mode);
	const pw = mode === "encrypted" ? [PW] : [];
	let r = m.run(["copy"], pw);
	expect(r.status, r.stdout + r.stderr).toBe(0);
	r = m.run(["cutover"], [...pw, PHRASE]);
	expect(r.status, r.stdout + r.stderr).toBe(0);
};
const calls = () => m.h.calls();
const bootOld = () => {
	m.reboot();
	m.h.set("active", "");
};
const order = () => (/BootOrder: (.*)/.exec(m.efi())?.[1] ?? "").split(",");
const id = (label: string) =>
	new RegExp(`Boot(\\w{4})\\* ${label}`).exec(m.efi())?.[1];

describe("boot-new", () => {
	test("after a power cut at BootNext it sets the entries and the next boot, once, without doubling anything", () => {
		m = moveHost();
		m.h.set("kill-on-efibootmgr", "-n 0");
		m.prepare("plain");
		expect(m.run(["copy"]).status).toBe(0);
		expect(m.run(["cutover"], [PHRASE]).status).not.toBe(0);
		expect(m.efi()).not.toContain("BootNext");
		bootOld();
		m.h.set("kill-on-efibootmgr", "never-matches-this");
		const r = m.run(["boot-new"]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("Reboot now");
		expect(m.efi().match(/neod new disk/g)).toHaveLength(1);
		expect(m.efi().match(/neod old disk/g)).toHaveLength(1);
		expect(/BootNext: (.*)/.exec(m.efi())?.[1]).toBe(id("neod new disk"));
	});

	test("it can be repeated and says what to expect on an encrypted host", () => {
		cutOver("encrypted");
		bootOld();
		const r = m.run(["boot-new"]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("unlock");
		expect(m.efi().match(/neod new disk/g)).toHaveLength(1);
	});

	test("it refuses before the cut-over", () => {
		m = moveHost();
		m.prepare("plain");
		const r = m.run(["boot-new"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("needs a finished cut-over");
	});

	test("it refuses when the disk behind the new name is not the recorded one", () => {
		cutOver();
		bootOld();
		m.h.set("lsblk/nvme0n1.PTUUID", "00000000");
		const before = calls().length;
		const r = m.run(["boot-new"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("not the new disk of the record");
		expect(
			calls()
				.slice(before)
				.filter((c) => /^efibootmgr -[cnoB]/.test(c)),
		).toHaveLength(0);
	});

	test("on the new disk it refuses", () => {
		cutOver();
		m.asNewDisk("plain");
		const r = m.run(["boot-new"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("runs on the old disk");
	});
});

describe("finish", () => {
	test("the happy path: verify, the permanent boot, the record kept for 7 days", () => {
		cutOver("plain", "vm-one\n");
		m.h.set("vms", "vm-one\n");
		m.asNewDisk("plain");
		const before = calls().length;
		const r = m.run(["finish"], [FINISH]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const c = calls().slice(before);
		expect(c).toContain("verify");
		// grub-install with the firmware entry, then the removable fallback
		const gi = c.filter((x) => x.startsWith("grub-install"));
		expect(gi).toHaveLength(2);
		expect(gi[0]).not.toContain("--no-nvram");
		expect(gi[1]).toContain("--removable");
		// the trial entry is gone; debian first, then the old disk, then the rest as they were
		expect(m.efi()).not.toContain("neod new disk");
		const o = order();
		expect(o[0]).toBe("0001");
		expect(o[1]).toBe(id("neod old disk"));
		expect(o).toContain("0000");
		expect(m.record("state")).toBe("kept");
		const fin = Number(m.record("finishedAt"));
		expect(fin).toBeGreaterThan(0);
		expect(Number(m.record("keepUntil")) - fin).toBe(7 * DAY);
		expect(m.record("cutoverAt")).toMatch(/^\d{13}$/);
		expect(m.run(["status"]).stdout).toContain("the way back until");
		// a second finish only reports
		const r2 = m.run(["finish"], []);
		expect(r2.status).toBe(0);
		expect(r2.stdout).toContain("finished already");
	});

	test("verify.sh failing stops it: the record stays trial and the firmware is untouched", () => {
		cutOver();
		m.asNewDisk("plain");
		m.h.set("verify-rc", "1");
		const before = calls().length;
		const r = m.run(["finish"], [FINISH]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("verify.sh found problems");
		expect(m.record("state")).toBe("trial");
		expect(
			calls()
				.slice(before)
				.some((x) => x.startsWith("grub-install")),
		).toBe(false);
	});

	test("a machine or stack that ran before and does not run now stops it, unless it is accepted by name", () => {
		cutOver("plain", "vm-one\n");
		m.asNewDisk("plain");
		m.h.set("vms", "");
		m.h.set("compose-projects", "");
		let r = m.run(["finish"], [FINISH]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("vm:vm-one");
		expect(r.stderr).toContain("stack:web");
		expect(m.record("state")).toBe("trial");
		r = m.run(["finish", "--accept-missing", "vm-one"], [FINISH]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("stack:web");
		r = m.run(["finish", "--accept-missing", "vm-one,web"], [FINISH]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.record("state")).toBe("kept");
	});

	test("a wrong phrase changes nothing", () => {
		cutOver();
		m.asNewDisk("plain");
		const r = m.run(["finish"], ["yes"]);
		expect(r.status).toBe(1);
		expect(m.record("state")).toBe("trial");
		expect(
			calls().some((x) =>
				x.startsWith(
					"grub-install --target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=debian --removable",
				),
			),
		).toBe(false);
	});

	test("on the old disk it refuses", () => {
		cutOver();
		const r = m.run(["finish"], [FINISH]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("runs on the new disk");
	});

	test("on a disk that is not the recorded new disk it refuses", () => {
		cutOver();
		m.asNewDisk("plain");
		m.h.set("lsblk/nvme0n1.PTUUID", "00000000");
		const r = m.run(["finish"], [FINISH]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("not the new disk of the record");
		expect(m.record("state")).toBe("trial");
	});

	test("on a root partition other than the recorded one it refuses", () => {
		cutOver();
		m.asNewDisk("plain");
		m.h.set("findmnt/SOURCE_", "/dev/nvme0n1p2");
		const r = m.run(["finish"], [FINISH]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("not the root partition");
	});

	test("encrypted: it needs neo-preboot check and the proof that the unlock environment opened the volume", () => {
		cutOver("encrypted");
		m.asNewDisk("encrypted");
		m.h.set("neo-preboot-check-rc", "1");
		let r = m.run(["finish"], [FINISH]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("neo-preboot check");
		m.h.set("neo-preboot-check-rc", "0");
		rmSync(join(m.h.root, "run/neo-preboot/opened"));
		r = m.run(["finish"], [FINISH]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("opened");
		expect(m.record("state")).toBe("trial");
		m.put("run/neo-preboot/opened", "1\n");
		r = m.run(["finish"], [FINISH]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.record("state")).toBe("kept");
	});

	test("encrypted: the opened volume is traced to its disk through the inverse tree, where PKNAME gives nothing (found by the QEMU proof E1)", () => {
		cutOver("encrypted");
		m.asNewDisk("encrypted");
		// what the real lsblk gave on the new host: no PKNAME for the opened volume, but the inverse tree is complete
		m.h.set("lsblk/neo-root.PKNAME", "");
		m.h.set(
			"lsblk-inverse/neo-root",
			"/dev/mapper/neo-root crypt\n/dev/nvme0n1p3 part\n/dev/nvme0n1 disk\n",
		);
		const r = m.run(["finish"], [FINISH]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.record("state")).toBe("kept");
	});

	test("a power cut at BootOrder leaves the trial; finish again goes through with one debian entry first", () => {
		cutOver();
		m.asNewDisk("plain");
		m.h.set("kill-on-efibootmgr", "-o");
		const r1 = m.run(["finish"], [FINISH]);
		expect(r1.status).not.toBe(0);
		expect(m.record("state")).toBe("trial");
		m.h.set("kill-on-efibootmgr", "never-matches-this");
		const r2 = m.run(["finish"], [FINISH]);
		expect(r2.status, r2.stdout + r2.stderr).toBe(0);
		expect(m.record("state")).toBe("kept");
		expect(m.efi()).not.toContain("neod new disk");
		expect(order()[0]).toBe("0001");
		expect(order().filter((x) => x === "0001")).toHaveLength(1);
	});
});

describe("a firmware that efibootmgr cannot read", () => {
	// QEMU proof P7: finish ended without a word after grub-install (set -e on an assignment whose pipeline failed)
	test("finish and way-back say so, and change nothing", () => {
		cutOver();
		m.asNewDisk("plain");
		m.h.set("efibootmgr-rc", "2");
		const before = calls().length;
		for (const [args, typed] of [
			[["finish"], [FINISH]],
			[["way-back"], [BACK_NEW]],
		] as const) {
			const r = m.run([...args], [...typed]);
			expect(r.status, args[0]).toBe(1);
			expect(r.stderr, args[0]).toContain("efibootmgr does not work here");
		}
		expect(m.record("state")).toBe("trial");
		expect(
			calls()
				.slice(before)
				.some((c) => c.startsWith("grub-install")),
		).toBe(false);
	});

	test("on the old disk the way back still starts it, and says where to choose the disk", () => {
		cutOver("plain", "vm-one\n");
		bootOld();
		m.h.set("vms", "");
		m.h.set("efibootmgr-rc", "2");
		const before = calls().length;
		const r = m.run(["way-back", "--confirm"], [BACK_OLD]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout + r.stderr).toContain("firmware boot menu");
		expect(m.record("state")).toBe("way-back");
		expect(calls().slice(before)).toContain("systemctl start -- neo.service");
	});
});

describe("way-back", () => {
	test("on the new disk: the typed phrase names both disks, then the next boot is the old disk", () => {
		cutOver();
		m.asNewDisk("plain");
		let r = m.run(["way-back"], ["no"]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("NEOSSD000001");
		expect(r.stderr).toContain("NEOMOVE000002");
		expect(r.stderr).toContain("NOT on the old disk");
		expect(m.efi()).not.toContain(`BootNext: ${id("neod old disk")}`);
		r = m.run(["way-back"], [BACK_NEW]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(/BootNext: (.*)/.exec(m.efi())?.[1]).toBe(id("neod old disk"));
		expect(m.record("state")).toBe("trial");
	});

	test("on the new disk after finish it works too", () => {
		cutOver();
		m.asNewDisk("plain");
		expect(m.run(["finish"], [FINISH]).status).toBe(0);
		const r = m.run(["way-back"], [BACK_NEW]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(/BootNext: (.*)/.exec(m.efi())?.[1]).toBe(id("neod old disk"));
		expect(m.record("state")).toBe("kept");
	});

	test("on the old disk it needs --confirm and the typed phrase", () => {
		cutOver("plain", "vm-one\n");
		bootOld();
		let r = m.run(["way-back"], [BACK_OLD]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("--confirm");
		expect(m.exists("etc/neo/system-move-superseded")).toBe(true);
		r = m.run(["way-back", "--confirm"], ["yes"]);
		expect(r.status).toBe(1);
		expect(m.exists("etc/neo/system-move-superseded")).toBe(true);
		expect(m.record("state")).toBe("superseded");
	});

	test("on the old disk: the hold-back goes, the record says way-back, the old disk is first, the held units and VMs start", () => {
		cutOver("plain", "vm-one\n");
		bootOld();
		m.h.set("vms", "");
		const before = calls().length;
		const r = m.run(["way-back", "--confirm"], [BACK_OLD]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.exists("etc/neo/system-move-superseded")).toBe(false);
		for (const u of ["docker.service", "neo.service"])
			expect(existsSync(join(m.h.root, "etc/systemd/system", `${u}.d`))).toBe(
				false,
			);
		expect(m.record("state")).toBe("way-back");
		expect(order()[0]).toBe(id("neod old disk"));
		expect(m.efi()).not.toContain("BootNext");
		const c = calls().slice(before);
		expect(c.some((x) => x === "systemctl start -- neo.service")).toBe(true);
		expect(c.some((x) => x === "systemctl start -- docker.service")).toBe(true);
		expect(c).toContain("virsh start vm-one");
		expect(m.run(["status"]).stdout).toContain("prepare --redo");
	});

	test("a power cut at BootOrder leaves a usable old disk; way-back --confirm finishes it", () => {
		cutOver();
		bootOld();
		m.h.set("kill-on-efibootmgr", "-o");
		const r1 = m.run(["way-back", "--confirm"], [BACK_OLD]);
		expect(r1.status).not.toBe(0);
		expect(m.exists("etc/neo/system-move-superseded")).toBe(false);
		expect(m.record("state")).toBe("way-back");
		m.h.set("kill-on-efibootmgr", "never-matches-this");
		const r2 = m.run(["way-back", "--confirm"], [BACK_OLD]);
		expect(r2.status, r2.stdout + r2.stderr).toBe(0);
		expect(order()[0]).toBe(id("neod old disk"));
	});

	test("before the cut-over there is nothing to go back from", () => {
		m = moveHost();
		m.prepare("plain");
		const r = m.run(["way-back", "--confirm"], [BACK_OLD]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("nothing to go back from");
	});
});

// Review I1: the entries were found by their label only, so one of an earlier prepare or move was used again although it pointed nowhere, or at
// another disk.
describe("firmware entries of an earlier move", () => {
	const GONE = "99999999-0000-4000-8000-000000000009";
	const setEfi = (text: string) => m.h.set("efi", text.trimEnd());
	/** an entry with this label on a partition that is not one of this move, last in BootOrder */
	const stale = (label: string, boot: string) =>
		setEfi(
			`${m.efi().replace(/BootOrder: (.*)/, `BootOrder: $1,${boot}`)}Boot${boot}* ${label}\tHD(1,GPT,${GONE},0x800,0x100000)/File(loader.efi)`,
		);
	/** the entry `neod old disk` points somewhere else from here on */
	const loseOld = () =>
		setEfi(
			m
				.efi()
				.replace(/(neod old disk\tHD\(1,GPT,)[0-9a-f-]+/, `$1${GONE}`),
		);
	const guidOf = (label: string) =>
		new RegExp(`\\* ${label}\\tHD\\(1,GPT,([0-9a-f-]+),`).exec(m.efi())?.[1];
	const nextBoot = () => /BootNext: (.*)/.exec(m.efi())?.[1];

	test("a cut-over replaces both with entries on the partitions that are there now", () => {
		m = moveHost();
		m.prepare("plain");
		expect(m.run(["copy"]).status).toBe(0);
		stale("neod old disk", "0005");
		stale("neod new disk", "0006");
		const r = m.run(["cutover"], [PHRASE]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.efi()).not.toContain(GONE);
		expect(m.efi().match(/neod old disk/g)).toHaveLength(1);
		expect(m.efi().match(/neod new disk/g)).toHaveLength(1);
		expect(guidOf("neod old disk")).toBe(OLD_ESP_PARTUUID);
		expect(guidOf("neod new disk")).toBe(NEW_PARTUUID(1, 1));
		expect(nextBoot()).toBe(id("neod new disk"));
		// every id in BootOrder has its entry
		for (const n of order()) expect(m.efi()).toContain(`Boot${n}*`);
	});

	test("way-back, prepare --redo, copy, cut-over: the trial boots the partition of the second prepare", () => {
		cutOver();
		bootOld();
		expect(m.run(["way-back", "--confirm"], [BACK_OLD]).status).toBe(0);
		expect(m.efi()).not.toContain("neod new disk");
		const redo = m.run(
			["prepare", "--from", OLD, "--to", NEW, "--plain", "--redo"],
			[NEW_SERIAL, "erase the earlier move copy"],
		);
		expect(redo.status, redo.stdout + redo.stderr).toBe(0);
		expect(m.run(["copy"]).status).toBe(0);
		const r = m.run(["cutover"], [PHRASE]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(guidOf("neod new disk")).toBe(NEW_PARTUUID(2, 1));
		expect(nextBoot()).toBe(id("neod new disk"));
	});

	test.each([
		["of another disk", () => loseOld()],
		[
			"whose old disk is not there",
			() => rmSync(join(m.h.fx, "lsblk/sda1.PARTUUID")),
		],
	])("way-back on the new disk refuses an entry %s", (_what, break_) => {
		cutOver();
		m.asNewDisk("plain");
		break_();
		const r = m.run(["way-back"], [BACK_NEW]);
		expect(r.status, r.stdout + r.stderr).toBe(1);
		expect(r.stderr).toContain("points at the old disk of this move");
		expect(nextBoot()).not.toBe(id("neod old disk"));
	});

	test("finish does not put an entry of another disk second, and says so", () => {
		cutOver();
		m.asNewDisk("plain");
		loseOld();
		const r = m.run(["finish"], [FINISH]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout + r.stderr).toContain("firmware boot menu");
		expect(order()[1]).not.toBe(id("neod old disk"));
	});

	test("finish keeps the trial entry when there is no 'debian' entry on the new ESP", () => {
		cutOver();
		m.asNewDisk("plain");
		m.h.set("grub-no-entry", "1");
		const r = m.run(["finish"], [FINISH]);
		expect(r.status, r.stdout + r.stderr).toBe(1);
		expect(r.stderr).toContain("points at the new ESP");
		expect(m.efi()).toContain("neod new disk");
		expect(m.record("state")).toBe("trial");
	});

	test("way-back --confirm does not put an entry of another disk first", () => {
		cutOver();
		bootOld();
		loseOld();
		const r = m.run(["way-back", "--confirm"], [BACK_OLD]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout + r.stderr).toContain("firmware boot menu");
		expect(order()[0]).not.toBe(id("neod old disk"));
		expect(m.efi()).not.toContain("neod new disk");
	});

	// review m1: after a restart two NVMe drives may have swapped their names; layout.env still says the old one
	test("finishing a cut cut-over checks which disk it writes the entry for", () => {
		m = moveHost();
		m.h.set("kill-on-efibootmgr", "-n 0");
		m.prepare("plain");
		expect(m.run(["copy"]).status).toBe(0);
		expect(m.run(["cutover"], [PHRASE]).status).not.toBe(0);
		bootOld();
		m.h.set("kill-on-efibootmgr", "never-matches-this");
		m.h.set("lsblk/nvme0n1.PTUUID", "00000000");
		const before = calls().length;
		const r = m.run(["cutover"], []);
		expect(r.status, r.stdout + r.stderr).toBe(1);
		expect(r.stderr).toContain("not the new disk of the record");
		expect(
			calls()
				.slice(before)
				.filter((c) => /^efibootmgr -[cnoB]/.test(c)),
		).toHaveLength(0);
	});
});
