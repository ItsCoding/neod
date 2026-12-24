import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { type Move, moveHost, PW } from "./system-move-fixture.js";

// The encrypted cut-over: the preboot config and the recovery key go into the new root, the unlock inputs are checked again, the chroot builds the
// images with the unlock environment, the canary proves nothing leaked, and the key is shown once.

// a cut-over runs the real scripts several times (a few seconds each); a loaded machine needs room
vi.setConfig({ testTimeout: 120_000 });

let m: Move;
afterEach(() => m?.cleanup());

const PHRASE = "stop neod and move";
const KEY_FILE = "run/neo-move/recovery-key";
const newRoot = (rel: string) => join(m.h.root, "mnt/neo-move/root", rel);
const layout = (key: string) =>
	readFileSync(join(m.h.root, "var/lib/neo-move/layout.env"), "utf8")
		.split("\n")
		.find((l) => l.startsWith(`${key}=`))
		?.slice(key.length + 1) ?? "";
const preboot = () => {
	try {
		return readFileSync(join(m.h.state, "calls.preboot"), "utf8")
			.split("\n")
			.filter(Boolean);
	} catch {
		return [];
	}
};
const inputs = (skip: string[] = []) => {
	const all: Record<string, string> = {
		"etc/neo/preboot/authorized_keys": "ssh-ed25519 AAAA user\n",
		"etc/neo/preboot/net.env": "IFACE=eth0\nMODE=dhcp\n",
		"etc/neo/unlock-tls/cert.pem": "cert\n",
		"etc/neo/unlock-tls/key.pem": "key\n",
	};
	for (const [f, t] of Object.entries(all)) if (!skip.includes(f)) m.put(f, t);
};
const ready = (skip: string[] = []) => {
	m = moveHost();
	inputs(skip);
	m.h.set("allow-dd", "1");
	m.prepare("encrypted");
	const r = m.run(["copy"], [PW]);
	expect(r.status, r.stdout + r.stderr).toBe(0);
};
const cut = () => m.run(["cutover"], [PW, PHRASE]);
const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("cutover, encrypted, after a run that was killed with the volume open", () => {
	test("it closes the volume before the checks and completes (found by the QEMU proof G9)", () => {
		ready();
		m.h.set("kill-on-rsync", "--delete");
		expect(cut().status).not.toBe(0);
		rmSync(join(m.h.fx, "kill-on-rsync"));
		// what the kernel shows: the volume open on the third partition, the new root mounted from it
		const parts = join(m.h.fx, "lsblk-parts/nvme0n1");
		writeFileSync(
			parts,
			`${readFileSync(parts, "utf8")}neo-move-root crypt 0 0\n`,
		);
		m.h.set("lsblk/neo-move-root.TYPE", "crypt");
		m.h.set("lsblk/neo-move-root.MOUNTPOINT", newRoot(""));
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.record("state")).toBe("superseded");
	});
});

describe("cutover, encrypted", () => {
	test("preboot.conf, the key file (0600) and the markers are in the new root; the chroot work runs in order", () => {
		ready();
		const key = m.file(KEY_FILE).trim();
		expect(key).toMatch(/^([A-Z0-9]{7}-){7}[A-Z0-9]{7}$/);
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		const conf = JSON.parse(
			readFileSync(newRoot("etc/neo/preboot.conf"), "utf8"),
		);
		expect(conf).toMatchObject({
			version: 1,
			partUuid: layout("ROOT_PARTUUID"),
			mapper: "neo-root",
			layout: "fresh",
			sshPort: 2222,
			tailscale: "off",
		});
		const keyPath = newRoot("etc/neo/preboot/recovery/recovery-key");
		expect(readFileSync(keyPath, "utf8").trim()).toBe(key);
		expect(statSync(keyPath).mode & 0o777).toBe(0o600);
		expect(statSync(newRoot("etc/neo/preboot/recovery")).mode & 0o777).toBe(
			0o700,
		);
		expect(
			existsSync(newRoot("etc/neo/preboot/recovery/recovery-key.unseen")),
		).toBe(true);
		expect(existsSync(newRoot("var/lib/neo/header-backup.pending"))).toBe(true);
		const p = preboot().map((l) =>
			l.replace(/^neo-preboot\[chroot=[^\]]*\] /, ""),
		);
		expect(p.findIndex((l) => l.startsWith("ensure-packages"))).toBeLessThan(
			p.indexOf("refresh --now"),
		);
		expect(p.indexOf("refresh --now")).toBeLessThan(p.indexOf("pin"));
		expect(p).toContain("check");
		// the refresh units are enabled in the new root, before the image is built (found by the QEMU proof E1: verify.sh found them not enabled)
		const calls = m.h.calls();
		expect(calls).toContain(
			"systemctl enable neo-preboot-refresh.path neo-preboot-refresh.timer",
		);
		// the plain way is not taken
		expect(m.h.calls().some((c) => c.startsWith("update-initramfs"))).toBe(
			false,
		);
		// no crypttab line for the root: the unlock environment opens it
		expect(existsSync(newRoot("etc/crypttab"))).toBe(false);
	});

	describe("the packages are downloaded before the downtime (n3)", () => {
		const notInstalled = () => {
			m.h.set("dpkg-installed", "shim-signed\ngrub-efi-amd64-signed\n");
			m.h.set("apt-candidate", "1");
		};
		const aptCalls = () => m.h.calls().filter((c) => c.startsWith("apt-get"));

		test("cutover downloads dropbear-initramfs into its own folder before it stops anything, and the downtime installs them offline-first", () => {
			ready();
			notInstalled();
			const r = cut();
			expect(r.status, r.stdout + r.stderr).toBe(0);
			const dir = join(m.h.root, "var/lib/neo-move/debs");
			const apt = aptCalls();
			expect(apt[0]).toContain("update");
			expect(apt[1]).toContain("--download-only");
			expect(apt[1]).toContain(`-o Dir::Cache::archives=${dir}`);
			expect(apt[1]).toContain("dropbear-initramfs");
			// before the first stop of a unit
			const calls = m.h.calls();
			const dl = calls.findIndex((c) =>
				c.startsWith("apt-get install --download-only"),
			);
			const stop = calls.findIndex((c) => c.startsWith("systemctl stop"));
			expect(dl).toBeGreaterThan(-1);
			expect(dl).toBeLessThan(stop);
			// the files are in the new root's apt cache, and the helper is told to use them first
			expect(
				existsSync(
					newRoot(
						"var/cache/apt/archives/dropbear-initramfs_2024.86-1_amd64.deb",
					),
				),
			).toBe(true);
			expect(
				preboot().some((l) => l.endsWith("ensure-packages --offline-first")),
			).toBe(true);
			// the host's own apt cache and dpkg were not touched (no install without --download-only)
			expect(
				apt.some(
					(c) =>
						c.startsWith("apt-get install") && !c.includes("--download-only"),
				),
			).toBe(false);
		});

		test("a host that has the package downloads nothing", () => {
			ready();
			const r = cut();
			expect(r.status, r.stdout + r.stderr).toBe(0);
			expect(aptCalls()).toEqual([]);
			expect(existsSync(join(m.h.root, "var/lib/neo-move/debs"))).toBe(false);
		});

		test("a download that fails stops it before anything is stopped, and says so", () => {
			ready();
			notInstalled();
			m.h.set("apt-rc", "100");
			const before = m.h.calls().length;
			const r = cut();
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("could not be downloaded");
			expect(r.stderr).toContain("Nothing was stopped");
			expect(m.record("state")).toBe("copied");
			expect(
				m.h
					.calls()
					.slice(before)
					.some((c) => c.startsWith("systemctl stop")),
			).toBe(false);
		});

		test("an apt-get update that fails is the same: nothing is stopped", () => {
			ready();
			notInstalled();
			m.h.set("apt-update-rc", "100");
			const r = cut();
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("could not be downloaded");
		});
	});

	test("the key is printed exactly once, shredded, and never an argument", () => {
		ready();
		const key = m.file(KEY_FILE).trim();
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(count(r.stdout, key)).toBe(1);
		expect(r.stderr).not.toContain(key);
		expect(m.exists(KEY_FILE)).toBe(false);
		expect(m.h.calls().some((c) => c.startsWith("shred"))).toBe(true);
		const plain = key.replace(/-/g, "");
		for (const c of m.h.calls()) {
			expect(c).not.toContain(key);
			expect(c).not.toContain(plain);
			expect(c).not.toContain(PW);
		}
		// a second cutover (resume) does not show it again
		m.reboot();
		m.h.set("active", "docker.service\nneo.service\n");
		const r2 = m.run(["cutover"], []);
		expect(r2.status, r2.stdout + r2.stderr).toBe(0);
		expect(count(r2.stdout, key)).toBe(0);
	});

	test("the volume is closed at the end and the canary is gone from the new root", () => {
		ready();
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(m.h.calls()).toContain("cryptsetup close neo-move-root");
		expect(existsSync(newRoot("var/lib/neo-move/canary"))).toBe(false);
		expect(r.stdout).toContain("leak check");
	});

	test("an unlock input that did not come over stops it before the records; the services start again and the key stays unshown", () => {
		ready(["etc/neo/preboot/net.env"]);
		const key = m.file(KEY_FILE).trim();
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("incomplete");
		expect(r.stderr).toContain("/etc/neo/preboot/net.env");
		expect(r.stdout).not.toContain(key);
		expect(m.record("state")).toBe("copied");
		expect(m.exists("etc/neo/system-move-superseded")).toBe(false);
		expect(m.h.calls().some((c) => c.startsWith("systemctl start"))).toBe(true);
		expect(m.exists(KEY_FILE)).toBe(true);
		expect(m.h.calls().some((c) => c.startsWith("grub-install"))).toBe(false);
	});

	test("a Tailscale host needs its state file in the new root", () => {
		m = moveHost();
		inputs();
		m.put("etc/neo/preboot/ts-unlock/tailscaled.state", "{}\n");
		m.h.set("allow-dd", "1");
		m.prepare("encrypted");
		expect(m.run(["copy"], [PW]).status).toBe(0);
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(readFileSync(newRoot("etc/neo/preboot.conf"), "utf8")).toContain(
			'"tailscale": "host"',
		);
	});

	test("a canary found on p2 is a leak: no records, the new disk is not to be used", () => {
		ready();
		m.h.set("raw/nvme0n1p2", "junk __CANARY__ junk\n");
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("LEAK");
		expect(r.stderr).toContain("nvme0n1p2");
		expect(m.record("state")).toBe("copied");
		expect(m.exists("etc/neo/system-move-superseded")).toBe(false);
		expect(r.stdout).not.toContain(m.file(KEY_FILE).trim());
	});

	test("a canary in the reserve at the end of the disk is a leak, too", () => {
		ready();
		m.h.set("raw/nvme0n1", "__CANARY__\n");
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("reserve");
		expect(m.record("state")).toBe("copied");
	});

	// The volume is open over the root partition while the check runs, and lsblk lists what sits on a partition too, by device number: the volume
	// (254:x) before the NVMe partition (259:x). Asking for the parent that way gave the partition itself (found by the QEMU proof G5).
	test("the reserve is read on the disk although the opened volume is listed before the root partition", () => {
		ready();
		m.h.set("raw/nvme0n1", "__CANARY__\n");
		const r = cut();
		expect(r.stdout).toContain(
			"and the reserve of /dev/nvme0n1 from MiB 927610",
		);
		expect(r.stderr).toContain("LEAK: the canary is in the reserve");
	});

	test("what is not a disk is refused, not scanned", () => {
		ready();
		m.h.set("lsblk-inverse/nvme0n1p3", "/dev/nvme0n1p3 part\n");
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(1);
		expect(r.stderr).toContain("the leak check cannot name the disk");
		expect(m.record("state")).toBe("copied");
	});

	// the area that is read has to be the whole rest of the disk behind the last partition, no more and no less
	test.each([
		["ends 1 MiB early", -2048],
		["ends 1 MiB late", 2048],
	])("a root partition that %s stops the check", (_what, sectors) => {
		ready();
		const parts = readFileSync(
			join(m.h.fx, "lsblk-parts/nvme0n1"),
			"utf8",
		).split("\n");
		const i = parts.findIndex((l) => l.startsWith("nvme0n1p3 "));
		const [name, type, start, size] = (parts[i] ?? "").split(" ");
		parts[i] =
			`${name} ${type} ${start} ${Number(size) + Number(sectors) * 512}`;
		m.h.set("lsblk-parts/nvme0n1", parts.join("\n"));
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(1);
		expect(r.stderr).toContain("does not start where the last partition ends");
		expect(m.record("state")).toBe("copied");
		expect(m.exists("etc/neo/system-move-superseded")).toBe(false);
	});

	test("a dd that fails is a failed check, not zero hits", () => {
		ready();
		m.h.set("dd-rc", "1");
		const r = cut();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("cannot read");
		expect(m.record("state")).toBe("copied");
	});

	// a scan that saw nothing reads like a clean one (found by the first real G5: the cut-over went through over a planted token)
	test.each([
		["nvme0n1", "0"],
		["nvme0n1", "1048576"],
		["nvme0n1p2", "0"],
	])(
		"a read of %s that ended after %s bytes is a failed check, not zero hits",
		(dev, bytes) => {
			ready();
			m.h.set(`dd-bytes/${dev}`, bytes);
			const r = cut();
			expect(r.status, r.stdout + r.stderr).toBe(1);
			expect(r.stderr).toContain(`the leak check read ${bytes} of the `);
			expect(m.record("state")).toBe("copied");
			expect(m.exists("etc/neo/system-move-superseded")).toBe(false);
		},
	);

	test("the leak check says what it reads, and from where", () => {
		ready();
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain(
			"leak check: reading the ESP /dev/nvme0n1p1, /boot /dev/nvme0n1p2 and the reserve of /dev/nvme0n1 from MiB 927610",
		);
	});

	// the harness's control (qemu/guest/leak-probe.sh) calls the tool's own read: it has to load and answer before a run of hours depends on it
	test.each([
		["x __CANARY__ x\n", "CHECK PASS G5 the move tool's own raw read sees"],
		[
			"nothing here\n",
			"CHECK FAIL G5 the move tool's own raw read does not see",
		],
	])("leak-probe.sh with %j in the reserve", (reserve, line) => {
		ready();
		m.h.set("raw/nvme0n1", reserve);
		const qemu = fileURLToPath(
			new URL("../../install/tools/system-move/qemu/guest", import.meta.url),
		);
		const r = m.call(
			[
				`. "${qemu}/../../../state-lock/qemu/guest/checklib.sh"`,
				`set -- G5 "$MOVE_HOME/move.sh"`,
				"set +e",
				`. "${qemu}/leak-probe.sh"`,
			].join("\n"),
		);
		expect(r.stdout + r.stderr).toContain(line);
	});

	describe("the leak check reads raw disks (I2)", () => {
		// a grep that is told to run on a large input: it logs its flags, and fails (like an out-of-memory kill) when fx/grep-fail exists
		const withGrepShim = () => {
			const dir = join(m.h.base, "shim");
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "grep"),
				[
					"#!/bin/bash",
					'echo "grep $*" >>"$STUB_STATE/calls.grep"',
					'case " $* " in *" -a "*) echo "${LC_ALL:-unset}" >>"$STUB_STATE/calls.grep-lc" ;; esac',
					'if [ -f "$STUB_STATE/fx/grep-fail" ]; then case " $* " in *" -a "*) cat >/dev/null; exit "$(cat "$STUB_STATE/fx/grep-fail")" ;; esac; fi',
					'exec /usr/bin/grep "$@"',
					"",
				].join("\n"),
			);
			chmodSync(join(dir, "grep"), 0o755);
			return {
				PATH: `${dir}:${m.h.bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
			};
		};
		const grepCalls = () =>
			readFileSync(join(m.h.state, "calls.grep"), "utf8")
				.split("\n")
				.filter((l) => l.includes(" -a "));

		test("tens of MiB of zeros per device are scanned with grep -a -z, and nothing is found", () => {
			ready();
			const env = withGrepShim();
			// what a discarded reserve and an empty /boot are: zeros, with no newline in them
			for (const d of ["nvme0n1p1", "nvme0n1p2", "nvme0n1"]) {
				m.h.set(`raw-zeros/${d}`, "16");
			}
			const r = m.run(["cutover"], [PW, PHRASE], env);
			expect(r.status, r.stdout + r.stderr).toBe(0);
			const g = grepCalls();
			expect(g).toHaveLength(3);
			for (const l of g) expect(l, l).toContain("-a -z -c -F");
		});

		test("the raw reads run in the C locale (n2: -F over binary data in a UTF-8 locale is slow and may reject invalid sequences)", () => {
			ready();
			const env = withGrepShim();
			const r = m.run(["cutover"], [PW, PHRASE], env);
			expect(r.status, r.stdout + r.stderr).toBe(0);
			const lc = readFileSync(join(m.h.state, "calls.grep-lc"), "utf8")
				.split("\n")
				.filter(Boolean);
			expect(lc).toEqual(["C", "C", "C"]);
		});

		test("the data is synced before the raw read: the disk, not the page cache, is what the check sees (n2)", () => {
			ready();
			const r = cut();
			expect(r.status, r.stdout + r.stderr).toBe(0);
			const calls = m.h.calls();
			const pin = calls.findIndex((c) => c.startsWith("neo-preboot pin"));
			const dd = calls.findIndex((c, i) => i > pin && c.startsWith("dd if="));
			expect(pin).toBeGreaterThan(-1);
			expect(dd).toBeGreaterThan(pin);
			expect(calls.slice(pin, dd).some((c) => c.trim() === "sync")).toBe(true);
		});

		test("a canary after tens of MiB of zeros is still found", () => {
			ready();
			const env = withGrepShim();
			m.h.set("raw-zeros/nvme0n1p2", "16");
			m.h.set("raw-tail/nvme0n1p2", "x __CANARY__ x\n");
			const r = m.run(["cutover"], [PW, PHRASE], env);
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("LEAK");
			expect(m.record("state")).toBe("copied");
		});

		test("a grep that fails (killed, out of memory) is a failed check, not zero hits", () => {
			ready();
			const env = withGrepShim();
			m.h.set("grep-fail", "2");
			const r = m.run(["cutover"], [PW, PHRASE], env);
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("cannot scan");
			expect(r.stderr).toContain("exit 2");
			expect(m.record("state")).toBe("copied");
			expect(m.exists("etc/neo/system-move-superseded")).toBe(false);
		});

		test("a grep killed with exit 137 fails the same way", () => {
			ready();
			const env = withGrepShim();
			m.h.set("grep-fail", "137");
			const r = m.run(["cutover"], [PW, PHRASE], env);
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("exit 137");
		});
	});

	describe("apt in the chroot (I4)", () => {
		const readyWithLink = () => {
			m = moveHost();
			inputs();
			m.put(
				"etc/initramfs-tools/update-initramfs.conf",
				"update_initramfs=yes\n",
			);
			m.put("run/systemd/resolve/stub-resolv.conf", "nameserver 192.168.1.1\n");
			// a resolv.conf that is a link into /run, as on a Debian with systemd-resolved or NetworkManager: dangling in a chroot with a fresh /run
			symlinkSync(
				"../run/systemd/resolve/stub-resolv.conf",
				join(m.h.root, "etc/resolv.conf"),
			);
			m.h.set("allow-dd", "1");
			m.prepare("encrypted");
			const r = m.run(["copy"], [PW]);
			expect(r.status, r.stdout + r.stderr).toBe(0);
		};
		const snap = (f: string) => readFileSync(join(m.h.state, f), "utf8");
		const afterwards = () => {
			expect(readlinkSync(newRoot("etc/resolv.conf"))).toBe(
				"../run/systemd/resolve/stub-resolv.conf",
			);
			expect(
				readFileSync(
					newRoot("etc/initramfs-tools/update-initramfs.conf"),
					"utf8",
				),
			).toBe("update_initramfs=yes\n");
			expect(existsSync(newRoot("etc/resolv.conf.neo-move-orig"))).toBe(false);
			expect(
				existsSync(
					newRoot("etc/initramfs-tools/update-initramfs.conf.neo-move-orig"),
				),
			).toBe(false);
		};

		test("ensure-packages sees a resolv.conf that works and no initramfs update; the image build sees the real settings again; all is as it was afterwards", () => {
			readyWithLink();
			const r = cut();
			expect(r.status, r.stdout + r.stderr).toBe(0);
			// during apt: a regular file with the host's resolver, and the update of the initramfs held back (dropbear's postinst would build one)
			expect(snap("resolv-ensure-packages.kind").trim()).toBe("file");
			expect(snap("resolv-ensure-packages.txt")).toBe(
				"nameserver 192.168.1.1\n",
			);
			expect(snap("uic-ensure-packages.txt")).toBe("update_initramfs=no\n");
			// the one build comes after apt, with the settings of the host
			expect(snap("uic-refresh.txt")).toBe("update_initramfs=yes\n");
			afterwards();
		});

		test("a failure of apt restores the resolv.conf link and the initramfs settings on the way out", () => {
			readyWithLink();
			m.h.set("neo-preboot-ensure-packages-rc", "1");
			const r = cut();
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("ensure-packages failed");
			expect(m.record("state")).toBe("copied");
			afterwards();
		});
	});

	test("neo-preboot check of the new root runs while /dev, /proc and /sys are still bound (m5)", () => {
		ready();
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(preboot().some((l) => l.endsWith(" check"))).toBe(true);
		expect(
			readFileSync(join(m.h.state, "preboot-check.binds"), "utf8").trim(),
		).toBe("bound");
	});

	test("a power cut between clearing and adding keyslot 1: the rerun fills the empty slot instead of failing on it (m2)", () => {
		ready();
		const old = m.file(KEY_FILE).trim();
		m.reboot();
		m.h.set("active", "docker.service\nneo.service\n");
		m.h.set("allow-dd", "1");
		rmSync(join(m.h.root, KEY_FILE));
		// the cut is at the call of luksAddKey: luksKillSlot has run, the slot is empty
		m.h.set("kill-on-cryptsetup", "luksAddKey");
		const first = cut();
		expect(first.status).not.toBe(0);
		expect(existsSync(join(m.h.fx, "luks-key1-nvme0n1p3"))).toBe(false);
		expect(m.record("state")).toBe("copied");
		rmSync(join(m.h.fx, "kill-on-cryptsetup"));
		m.reboot();
		m.h.set("active", "docker.service\nneo.service\n");
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout + r.stderr).toContain("empty already");
		const shown = readFileSync(
			newRoot("etc/neo/preboot/recovery/recovery-key"),
			"utf8",
		).trim();
		expect(shown).not.toBe(old);
		expect(count(r.stdout, shown)).toBe(1);
		// the slot holds the key that is shown
		expect(
			readFileSync(join(m.h.fx, "luks-key1-nvme0n1p3"), "utf8").trim(),
		).toBe(shown.replaceAll("-", ""));
	});

	test("a killed run left the volume open with nothing mounted: this run takes it over and closes it (review minor 3)", () => {
		ready();
		const mapper = join(m.h.root, "dev/mapper/neo-move-root");
		mkdirSync(join(m.h.root, "dev/mapper"), { recursive: true });
		writeFileSync(mapper, "");
		// nothing is mounted at the new root, so the old code never looked at the mapper
		const r = m.call(
			'move_load_layout; move_clear_stale_target; echo "opened=$MOVE_MAPPER_OPENED"; move_umount_target',
		);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toContain("opened=1");
		expect(m.h.calls()).toContain("cryptsetup close neo-move-root");
		expect(existsSync(mapper)).toBe(false);
	});

	test("a power cut after the records and before the key was printed: the message says the key may not have been shown and where to read it (m1)", () => {
		ready();
		m.h.set("kill-on-efibootmgr", "-n 0");
		const r1 = cut();
		expect(r1.status).not.toBe(0);
		expect(m.record("state")).toBe("superseded");
		// the reboot empties /run: the key file is gone, and it was never printed
		m.reboot();
		m.h.set("active", "docker.service\nneo.service\n");
		rmSync(join(m.h.root, KEY_FILE), { force: true });
		m.h.set("kill-on-efibootmgr", "never-matches-this");
		const r2 = m.run(["cutover"], []);
		expect(r2.status, r2.stdout + r2.stderr).toBe(0);
		expect(r2.stderr).not.toContain("shown already");
		expect(r2.stderr).toContain("not on this screen any more");
		expect(r2.stderr).toContain("neo-unlock recovery-kit");
		// and it is really there
		expect(
			readFileSync(
				newRoot("etc/neo/preboot/recovery/recovery-key"),
				"utf8",
			).trim(),
		).toMatch(/^[0-9A-Z-]{20,}$/);
	});

	test("a reboot between prepare and cutover loses the key in RAM: keyslot 1 is made new and the new key is shown", () => {
		ready();
		const old = m.file(KEY_FILE).trim();
		m.reboot();
		m.h.set("active", "docker.service\nneo.service\n");
		m.h.set("allow-dd", "1");
		// the tmpfs is empty after the reboot
		rmSync(join(m.h.root, KEY_FILE));
		const r = cut();
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stderr).toContain("NEW key");
		expect(
			m.h.calls().some((c) => c.startsWith("cryptsetup luksKillSlot")),
		).toBe(true);
		expect(m.h.calls().some((c) => c.startsWith("cryptsetup luksAddKey"))).toBe(
			true,
		);
		const shown = readFileSync(
			newRoot("etc/neo/preboot/recovery/recovery-key"),
			"utf8",
		).trim();
		expect(shown).not.toBe(old);
		expect(count(r.stdout, shown)).toBe(1);
		expect(count(r.stdout, old)).toBe(0);
	});
});
