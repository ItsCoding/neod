import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
	type Move,
	moveHost,
	OLD_ESP_UUID,
	OLD_ROOT_UUID,
} from "./system-move-fixture.js";

// install/tools/system-move/boot-lib.sh: the fstab and swap file of the new root, the chroot work (initramfs, GRUB without NVRAM, the menu), what must be
// true before the new disk may be called bootable, and the firmware entries (NVRAM only; the old ESP is never written).

// a cut-over runs the real scripts several times (a few seconds each); a loaded machine needs room
vi.setConfig({ testTimeout: 120_000 });

let m: Move;
afterEach(() => m?.cleanup());

const PHRASE = "stop neod and move";
const cut = () => m.run(["cutover"], [PHRASE]);
const ready = () => {
	m = moveHost();
	m.prepare("plain");
	const r = m.run(["copy"]);
	expect(r.status, r.stdout + r.stderr).toBe(0);
};
const newRoot = (rel: string) => join(m.h.root, "mnt/neo-move/root", rel);
const layout = (key: string) =>
	readFileSync(join(m.h.root, "var/lib/neo-move/layout.env"), "utf8")
		.split("\n")
		.find((l) => l.startsWith(`${key}=`))
		?.slice(key.length + 1) ?? "";
const calls = () => m.h.calls();
const idx = (c: string, from = 0) =>
	calls().findIndex((x, i) => i >= from && x.startsWith(c));
const bootAfterCut = () => {
	m.reboot();
	m.h.set("active", "docker.service\nneo.service\n");
};

describe("the new root's fstab", () => {
	test("/ and /boot/efi get the new UUIDs, /boot is added, other lines stay, the old fstab is untouched", () => {
		ready();
		const old = m.file("etc/fstab");
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const f = readFileSync(newRoot("etc/fstab"), "utf8");
		expect(f).toContain(`UUID=${layout("ROOT_UUID")} / ext4`);
		expect(f).toContain(`UUID=${layout("ESP_UUID")} /boot/efi vfat`);
		expect(f).toContain(`UUID=${layout("BOOT_UUID")} /boot ext4`);
		expect(f).toContain("192.168.1.5:/export /mnt/neo/share nfs defaults 0 0");
		expect(f).not.toContain(OLD_ROOT_UUID);
		expect(f).not.toContain(OLD_ESP_UUID);
		expect(f.match(/ \/boot ext4/g)).toHaveLength(1);
		expect(m.file("etc/fstab")).toBe(old);
	});

	test("an existing /boot line is rewritten, not doubled", () => {
		ready();
		m.put(
			"etc/fstab",
			`${m.file("etc/fstab")}UUID=22222222-2222-4222-8222-222222222222 /boot ext4 defaults 0 2\n`,
		);
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const f = readFileSync(newRoot("etc/fstab"), "utf8");
		expect(f.match(/ \/boot ext4/g)).toHaveLength(1);
		expect(f).toContain(`UUID=${layout("BOOT_UUID")} /boot ext4`);
		expect(f).not.toContain("22222222");
	});

	test("an fstab that does not name the old root exactly once is refused by the check of cutover (m6): nothing is stopped", () => {
		ready();
		m.put(
			"etc/fstab",
			`${m.file("etc/fstab")}UUID=${OLD_ROOT_UUID} /srv ext4 defaults 0 2\n`,
		);
		const before = calls().length;
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stdout + r.stderr).toContain("cannot be rewritten");
		expect(m.record("state")).toBe("copied");
		expect(m.exists("etc/neo/system-move-superseded")).toBe(false);
		expect(
			calls()
				.slice(before)
				.some((c) => c.startsWith("systemctl stop")),
		).toBe(false);
	});

	test("the rewrite itself still refuses such an fstab, and leaves the new root's fstab as it was", () => {
		ready();
		const root = join(m.h.root, "mnt/rewrite-test");
		mkdirSync(join(root, "etc"), { recursive: true });
		const bad = `UUID=${OLD_ROOT_UUID} / ext4 defaults 0 1\nUUID=${OLD_ESP_UUID} /boot/efi vfat defaults 0 1\nUUID=${OLD_ROOT_UUID} /srv ext4 defaults 0 2\n`;
		writeFileSync(join(root, "etc/fstab"), bad);
		const r = m.call(
			`move_rewrite_fstab "${root}" ${OLD_ROOT_UUID} 22222222-aaaa-4bbb-8ccc-000000000002 ${OLD_ESP_UUID} BBBB-0002 33333333-aaaa-4bbb-8ccc-000000000003`,
		);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("fstab");
		expect(readFileSync(join(root, "etc/fstab"), "utf8")).toBe(bad);
		expect(existsSync(join(root, "etc/fstab.neo-new"))).toBe(false);
	});

	test("a swap file is made new with the old size, 0600, and no crypttab line appears", () => {
		ready();
		m.put("etc/fstab", `${m.file("etc/fstab")}/swapfile none swap sw 0 0\n`);
		m.put("swapfile", "123456789012");
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(
			calls().some((c) => c === `fallocate -l 12 ${newRoot("swapfile")}`),
		).toBe(true);
		expect(calls().some((c) => c === `mkswap ${newRoot("swapfile")}`)).toBe(
			true,
		);
		expect(existsSync(newRoot("etc/crypttab"))).toBe(false);
	});

	test("RESUME naming a device becomes none", () => {
		ready();
		m.put("etc/initramfs-tools/conf.d/resume", "RESUME=UUID=abc\n");
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(
			readFileSync(newRoot("etc/initramfs-tools/conf.d/resume"), "utf8"),
		).toBe("RESUME=none\n");
		expect(m.file("etc/initramfs-tools/conf.d/resume")).toBe(
			"RESUME=UUID=abc\n",
		);
	});
});

describe("the chroot work (plain)", () => {
	test("initramfs, grub-install without NVRAM, update-grub, in this order, with the mounts bound and unbound", () => {
		ready();
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const upd = idx("update-initramfs -u -k all");
		const gi = idx("grub-install --target=x86_64-efi");
		const ug = idx("update-grub");
		expect(upd).toBeGreaterThan(-1);
		expect(gi).toBeGreaterThan(upd);
		expect(ug).toBeGreaterThan(gi);
		expect(calls()[gi]).toContain("--efi-directory=/boot/efi");
		expect(calls()[gi]).toContain("--bootloader-id=debian");
		expect(calls()[gi]).toContain("--no-nvram");
		// no preboot work in a plain move
		expect(calls().some((c) => c.startsWith("neo-preboot"))).toBe(false);
		const mounts = calls().filter((c) => c.startsWith("mount "));
		for (const d of ["dev", "dev/pts", "proc", "sys", "run"]) {
			expect(mounts.some((c) => c.endsWith(` ${newRoot(d)}`))).toBe(true);
		}
		// everything bound is unbound again
		const mt = readFileSync(join(m.h.state, "mounts"), "utf8");
		expect(mt).not.toContain(newRoot("proc"));
		expect(mt).not.toContain(newRoot("dev"));
	});

	test("the boot checks pass: the ESP stub, grub.cfg and the shim are on the new disk, none of it on the old one", () => {
		ready();
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(
			readFileSync(newRoot("boot/efi/EFI/debian/grub.cfg"), "utf8"),
		).toContain(layout("BOOT_UUID"));
		const cfg = readFileSync(newRoot("boot/grub/grub.cfg"), "utf8");
		expect(cfg).toContain(`root=UUID=${layout("ROOT_UUID")}`);
		expect(cfg).not.toContain(OLD_ROOT_UUID);
		// the old system's /boot is as it was
		expect(m.file("boot/grub/grub.cfg")).toContain(OLD_ROOT_UUID);
	});

	test("a grub.cfg that still names the old root stops the cut-over before the records", () => {
		ready();
		m.h.set("grub-root-uuid", OLD_ROOT_UUID);
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("cannot boot yet");
		expect(m.record("state")).toBe("copied");
		expect(m.exists("etc/neo/system-move-superseded")).toBe(false);
		expect(calls().some((c) => c.startsWith("efibootmgr -c"))).toBe(false);
	});

	test("an ESP stub that searches another file system stops it", () => {
		ready();
		m.h.set("grub-search-uuid", "deadbeef-0000-4000-8000-000000000000");
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("does not search the file system of /boot");
	});

	test("a missing shim stops it", () => {
		ready();
		m.h.set("no-shim", "1");
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("shimx64.efi");
	});

	test("an initramfs without the nvme driver stops it", () => {
		ready();
		m.h.set("lsinitramfs-default", "usr/bin/busybox");
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("nvme");
		expect(m.record("state")).toBe("copied");
	});

	test("an initramfs of thousands of lines with nvme early is not 'no nvme driver' (I5: grep -q + pipefail + SIGPIPE)", () => {
		ready();
		m.h.set("lsinitramfs-big", "1");
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.record("state")).toBe("superseded");
	});

	test("an initramfs of thousands of lines without nvme still stops it", () => {
		ready();
		m.h.set("lsinitramfs-big", "nonvme");
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("no nvme driver");
	});

	test("a failing grub-install stops it and says the old disk is unchanged", () => {
		ready();
		m.h.set("grub-install-rc", "1");
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("grub-install failed");
		expect(r.stderr).toContain("old disk is unchanged");
		expect(m.record("state")).toBe("copied");
	});
});

describe("the mounts of the chroot (I3)", () => {
	const inChroot = (d: string) =>
		["dev", "proc", "sys", "run"].some(
			(x) => d === newRoot(x) || d.startsWith(`${newRoot(x)}/`),
		);
	const last = (c: string) => c.split(" ").pop() ?? "";
	const chrootMounts = () =>
		readFileSync(join(m.h.state, "mounts"), "utf8")
			.split("\n")
			.filter(inChroot);

	test("a failure inside the chroot unbinds every mount on the way out, in reverse order", () => {
		ready();
		m.h.set("grub-install-rc", "1");
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("grub-install failed");
		expect(chrootMounts()).toEqual([]);
		const binds = calls()
			.filter((c) => c.startsWith("mount ") && !c.includes("remount"))
			.map(last)
			.filter(inChroot);
		const unbinds = calls()
			.filter((c) => c.startsWith("umount "))
			.map(last)
			.filter(inChroot);
		expect(binds.length).toBeGreaterThanOrEqual(5);
		expect(unbinds).toEqual([...binds].reverse());
	});

	test("a failure of the first chroot command unbinds too (update-initramfs)", () => {
		ready();
		m.h.set("update-initramfs-rc", "1");
		const r = cut();
		expect(r.status).toBe(1);
		expect(chrootMounts()).toEqual([]);
		expect(m.record("state")).toBe("copied");
	});

	test("binding twice does not stack: what is mounted already is unmounted first", () => {
		ready();
		const root = join(m.h.root, "mnt/neo-move/x");
		mkdirSync(root, { recursive: true });
		const r = m.call(
			`move_chroot_bind "${root}"\nMOVE_CHROOT_BOUND=()\nmove_chroot_bind "${root}"`,
		);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const lines = readFileSync(join(m.h.state, "mounts"), "utf8").split("\n");
		for (const d of ["dev", "dev/pts", "proc", "sys", "run"]) {
			expect(lines.filter((l) => l === `${root}/${d}`)).toHaveLength(1);
		}
	});

	test("a cut-over that was killed with the new root mounted is run again: the root is unmounted first, not mounted a second time on top (n1)", () => {
		ready();
		m.h.set("kill-on-grub-install", "--target");
		expect(cut().status).not.toBe(0);
		const root = join(m.h.root, "mnt/neo-move/root");
		expect(readFileSync(join(m.h.state, "mounts"), "utf8")).toContain(
			`${root}\n`,
		);
		rmSync(join(m.h.fx, "kill-on-grub-install"), { force: true });
		const before = calls().length;
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stderr).toContain("still mounted from an earlier run");
		const second = calls().slice(before);
		const unmount = second.indexOf(`umount ${root}`);
		const mount = second.findIndex(
			(c) => c.startsWith("mount ") && c.endsWith(` ${root}`),
		);
		expect(unmount).toBeGreaterThan(-1);
		expect(mount).toBeGreaterThan(-1);
		expect(unmount).toBeLessThan(mount);
		// the binds of the killed run go before the root does
		expect(second.indexOf(`umount ${root}/proc`)).toBeLessThan(unmount);
	});

	test("a cut-over that was killed with its binds mounted is run again: they are unmounted before they are bound", () => {
		ready();
		m.h.set("kill-on-grub-install", "--target");
		expect(cut().status).not.toBe(0);
		// no reboot: the power did not go, only the session; the binds are still there
		expect(chrootMounts().length).toBeGreaterThanOrEqual(5);
		rmSync(join(m.h.fx, "kill-on-grub-install"), { force: true });
		const before = calls().length;
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const second = calls().slice(before);
		const dev = newRoot("dev");
		const unmount = second.indexOf(`umount ${dev}`);
		const bind = second.indexOf(`mount --bind /dev ${dev}`);
		expect(unmount).toBeGreaterThan(-1);
		expect(bind).toBeGreaterThan(unmount);
		expect(chrootMounts()).toEqual([]);
	});
});

describe("the firmware entries", () => {
	test("both entries are made, BootOrder keeps its order and appends them, BootNext is the new disk, the Windows entry is untouched", () => {
		ready();
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const efi = m.efi();
		expect(efi).toContain("neod old disk");
		expect(efi).toContain("neod new disk");
		expect(efi).toContain("Windows Boot Manager");
		const order = /BootOrder: (.*)/.exec(efi)?.[1] ?? "";
		expect(order.startsWith("0001,0000,")).toBe(true);
		expect(order.split(",")).toHaveLength(4);
		const next = /BootNext: (.*)/.exec(efi)?.[1] ?? "";
		const newId = /Boot(\w{4})\* neod new disk/.exec(efi)?.[1];
		expect(next).toBe(newId);
		// the old entry loads the old loader from the old ESP; the new one the shim on the new ESP
		expect(efi).toMatch(
			/neod old disk\tHD\(1,GPT,[^)]*\)\/File\(\\EFI\\debian\\shimx64\.efi\)/,
		);
		// nothing writes the old ESP or removes an entry
		expect(calls().some((c) => c.startsWith("efibootmgr -B"))).toBe(false);
		expect(m.exists("boot/efi/EFI/BOOT/BOOTX64.EFI")).toBe(false);
	});

	test("no removable fallback is written on the new ESP before finish", () => {
		ready();
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(existsSync(newRoot("boot/efi/EFI/BOOT/BOOTX64.EFI"))).toBe(false);
	});

	// review of n1 to n7, m8: the refusal is said inside `$(...)`, and nothing saw that it ended only the substitution
	test.each([
		["the old ESP", "sda1", 0],
		["the new ESP", "nvme0n1p1", 1],
	])(
		"%s that is no partition of a disk makes no boot entry for it",
		(_what, name, made) => {
			ready();
			m.h.set(`lsblk-inverse/${name}`, `/dev/${name} part\n`);
			const r = m.call("move_efi_entries /dev/nvme0n1p1");
			expect(r.status, r.stdout + r.stderr).not.toBe(0);
			expect(r.stderr).toContain(`/dev/${name} is not a partition`);
			expect(calls().filter((c) => c.startsWith("efibootmgr -c"))).toHaveLength(
				made,
			);
			expect(calls().some((c) => /^efibootmgr -(o|n) /.test(c))).toBe(false);
		},
	);

	test("a power cut at BootNext leaves the records done; running cutover again finishes without doubling the entries", () => {
		ready();
		m.h.set("kill-on-efibootmgr", "-n 0");
		const r1 = cut();
		expect(r1.status).not.toBe(0);
		expect(m.record("state")).toBe("superseded");
		expect(m.efi()).not.toContain("BootNext");
		bootAfterCut();
		m.h.set("kill-on-efibootmgr", "never-matches-this");
		const r2 = m.run(["cutover"], []);
		expect(r2.status, r2.stdout + r2.stderr).toBe(0);
		const efi = m.efi();
		expect(efi.match(/neod old disk/g)).toHaveLength(1);
		expect(efi.match(/neod new disk/g)).toHaveLength(1);
		expect(efi).toContain("BootNext");
	});

	test("a power cut at grub-install leaves the old system as it was; the next cutover goes through", () => {
		ready();
		m.h.set("kill-on-grub-install", "");
		const r1 = cut();
		expect(r1.status).not.toBe(0);
		expect(m.record("state")).toBe("copied");
		expect(m.exists("etc/neo/system-move-superseded")).toBe(false);
		expect(m.efi()).not.toContain("neod");
		bootAfterCut();
		m.h.set("kill-on-grub-install", "never-matches-this");
		m.h.set("kill-on-grub-install-n", "99");
		const r2 = cut();
		expect(r2.status, r2.stdout + r2.stderr).toBe(0);
		expect(m.record("state")).toBe("superseded");
	});

	test("the status after the cut-over names boot-new as the next step", () => {
		ready();
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.run(["status"]).stdout).toContain("move.sh boot-new");
	});
});
