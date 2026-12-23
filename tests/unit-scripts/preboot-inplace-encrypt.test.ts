import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { hashCode } from "../../apps/server/src/preboot/opener.js";
import {
	CODE_INPUT_MAX,
	lockPageHtml,
} from "../../apps/server/src/statelock/page.js";
import { submitPage } from "../support/preboot-page-harness.js";
import {
	BLOCK_SIZE,
	ESP_PARTUUID,
	FS_UUID,
	Initramfs,
	InplaceHost,
	ROOT_DEV,
	ROOT_PARTUUID,
	ROOT_SECTORS,
} from "./preboot-inplace-fixture.js";

// The encryption step (plan T31): the request on the running system, and the unlock environment's half (the mode, the first step with the password
// on stdin, every power cut). The TS side (the page, the console, the opener) is in apps/server/src/preboot/*.test.ts.

let h: InplaceHost;
afterEach(() => h?.cleanup());

const PASSWORD = "CANARY correct horse 91 battery";
const LUKS_ARGS =
	"--type luks2 --pbkdf argon2id --pbkdf-memory 524288 --iter-time 2000";
const KERNEL = "6.12.0-test-amd64";

/** an image listing that satisfies every `require` line of the allow-list, plus the in-place script */
function listing(): string {
	const lines = readFileSync(
		join(process.cwd(), "install/preboot/allow-list.txt"),
		"utf8",
	).split("\n");
	const files = new Set<string>(["neo-preboot/inplace-boot.sh"]);
	for (const l of lines) {
		const m = /^require(?:-if-\w+)?\s+(.*)$/.exec(l);
		if (m) files.add((m[1] as string).split("|")[0]?.replace(/\*/g, "X") ?? "");
	}
	return `${[...files].join("\n")}\n`;
}

// ------------------------------------------------------------------------------------------------------------------ the request

describe("inplace encrypt: the request on the running system", () => {
	const phrase = "encrypt this disk in place\n";
	const encrypt = (input = phrase) =>
		h.run(["inplace", "encrypt", "--root-part", ROOT_DEV], { input });
	const ready = (opts: { step?: string } = {}) => {
		h = new InplaceHost({ bootSeparate: true });
		// after the split the file system is 32 MiB smaller than its partition
		h.out(
			"tune2fs",
			`-l ${ROOT_DEV}`,
			`Block size: ${BLOCK_SIZE}\nBlock count: ${(ROOT_SECTORS * 512 - 32 * 1024 * 1024) / BLOCK_SIZE}\n`,
		);
		h.putJournal({
			version: 1,
			step: opts.step ?? "split-finished",
			cleaned: true,
		});
		h.put(`boot/vmlinuz-${KERNEL}`, "kernel\n");
		h.put(`boot/initrd.img-${KERNEL}`, "image\n");
		h.out("lsinitramfs", h.path(`boot/initrd.img-${KERNEL}`), listing());
		h.put(
			"boot/grub/grub.cfg",
			`submenu 'x' $menuentry_id_option 'gnulinux-advanced-${FS_UUID}' {\nmenuentry 'y' $menuentry_id_option 'gnulinux-${KERNEL}-advanced-${FS_UUID}' {\n}\n}\n`,
		);
	};

	test("check, the phrase, the record, preboot.conf, the one helper, the images, the pin; never a reboot", () => {
		ready();
		const r = encrypt();
		expect(r.status, r.stderr).toBe(0);
		expect(h.journal()).toMatchObject({
			version: "1",
			step: "encrypt-requested",
			partUuid: ROOT_PARTUUID,
			fsUuid: FS_UUID,
			espPartUuid: ESP_PARTUUID,
			shrink32: "false",
		});
		// preboot.conf as lib.sh writes it: layout inplace, the partition's PARTUUID
		const conf = h.read("etc/neo/preboot.conf");
		expect(conf).toContain(`"partUuid": "${ROOT_PARTUUID}"`);
		expect(conf).toContain('"layout": "inplace"');
		expect(conf).toContain('"tailscale": "off"');
		// the helper (conf first, then the helper, then the images, then the pin)
		const order = h.calls().map((c) => c.split(" ")[0]);
		expect(order.indexOf("update-initramfs")).toBeGreaterThan(-1);
		expect(h.exists("etc/dropbear/initramfs/dropbear.conf")).toBe(true);
		expect(h.exists("etc/kernel/postinst.d/zzz-neo-preboot-pin")).toBe(true);
		expect(h.exists("etc/initramfs-tools/conf.d/neo-preboot.conf")).toBe(true);
		expect(h.callsOf("apt-get")).toEqual([]);
		expect(h.callsOf("update-initramfs")).toEqual(["-u -k all"]);
		expect(order.indexOf("update-initramfs")).toBeLessThan(
			order.indexOf("grub-set-default"),
		);
		expect(h.callsOf("grub-set-default")).toHaveLength(1);
		expect(
			h.calls().some((c) => /^(reboot|shutdown|systemctl reboot)/.test(c)),
		).toBe(false);
		expect(r.stdout).toContain("reboot when ready");
		// nothing touched a disk
		expect(
			h
				.calls()
				.filter((c) =>
					/^(sfdisk|mkfs|wipefs|e2fsck|resize2fs [^-]|cryptsetup (luks|reencrypt|open))/.test(
						c,
					),
				),
		).toEqual([]);
	});

	describe("the one-time code", () => {
		const codeOf = (stdout: string): string => {
			const m =
				/ONE-TIME CODE: ([A-HJ-NP-Z2-9]{4})-([A-HJ-NP-Z2-9]{4})-([A-HJ-NP-Z2-9]{4})-([A-HJ-NP-Z2-9]{4})/.exec(
					stdout,
				);
			expect(m, stdout).not.toBeNull();
			return `${m?.[1]}${m?.[2]}${m?.[3]}${m?.[4]}`;
		};
		const dashed = (code: string): string =>
			code.match(/.{4}/g)?.join("-") ?? "";
		const containing = (needle: string, ...dirs: string[]) =>
			spawnSync("grep", ["-rlF", needle, ...dirs], { encoding: "utf8" })
				.stdout.trim()
				.split("\n")
				.filter(Boolean);

		test("is shown once, as 16 letters and digits (80 bits) without look-alikes in four groups, and only its sha256 is in the record", () => {
			ready();
			const r = encrypt();
			expect(r.status, r.stderr).toBe(0);
			const code = codeOf(r.stdout);
			expect(code).toMatch(/^[A-HJ-NP-Z2-9]{16}$/);
			// shown exactly once, in the shape the person types
			expect(r.stdout.split(dashed(code))).toHaveLength(2);
			expect(r.stdout).toContain("shown only this once");
			expect(h.journal()?.codeHash).toBe(
				`sha256:${createHash("sha256").update(code).digest("hex")}`,
			);
		});

		test("the unlock page takes the code exactly as the command printed it, and with no dashes, with spaces or in lower case", () => {
			ready();
			const r = encrypt();
			expect(r.status, r.stderr).toBe(0);
			// the text after "ONE-TIME CODE: " up to the end of the line, as the person copies it
			const printed = /ONE-TIME CODE: (.+)$/m.exec(r.stdout)?.[1] ?? "";
			expect(printed.length).toBeGreaterThan(16);
			const record = h.journal()?.codeHash;
			const html = lockPageHtml("preboot-set-password");
			const typedForms = [
				printed,
				printed.replace(/-/g, ""),
				printed.replace(/-/g, " "),
				printed.toLowerCase(),
				` ${printed} `,
			];
			for (const code of typedForms) {
				const page = submitPage(html, {
					code,
					pw: PASSWORD,
					pw2: PASSWORD,
				});
				expect(page.message, JSON.stringify(code)).not.toBe(
					"Enter the one-time code.",
				);
				expect(page.path, JSON.stringify(code)).toBe("/set-password");
				// what the page sends is the whole code: it hashes to what the shell kept
				expect(hashCode(String(page.sent?.code)), JSON.stringify(code)).toBe(
					record,
				);
				// and it fits what the server takes
				expect(String(page.sent?.code).length).toBeLessThanOrEqual(
					CODE_INPUT_MAX,
				);
			}
		});

		test("is nowhere else: not in the record, the config, a command line, the stand-ins' stdin, a file of the host or the error output", () => {
			ready();
			const r = encrypt();
			expect(r.status, r.stderr).toBe(0);
			const code = codeOf(r.stdout);
			expect(r.stderr).not.toContain(code);
			expect(containing(code, h.root, h.state)).toEqual([]);
			expect(containing(dashed(code), h.root, h.state)).toEqual([]);
		});

		test("every request makes a new code", () => {
			ready();
			const first = codeOf(encrypt().stdout);
			h.rc(
				"cryptsetup",
				`isLuks -- ${h.path(`dev/disk/by-partuuid/${ROOT_PARTUUID}`)}`,
				1,
			);
			const cancelled = h.run(["inplace", "cancel"]);
			expect(cancelled.status, cancelled.stderr).toBe(0);
			h.putJournal({ version: 1, step: "split-finished", cleaned: true });
			const second = encrypt();
			expect(second.status, second.stderr).toBe(0);
			expect(codeOf(second.stdout)).not.toBe(first);
		});

		test("a request that is withdrawn (the images failed) shows no code", () => {
			ready();
			h.rc("update-initramfs", "-u -k all", 1, 0);
			const r = encrypt();
			expect(r.status).toBe(1);
			expect(r.stdout).not.toContain("ONE-TIME CODE");
		});
	});

	test("installs dropbear-initramfs through the helper when it is not there", () => {
		ready();
		h.rc("dpkg-query", "default", 1);
		h.out("dpkg-query", "default", "");
		const r = encrypt();
		expect(r.status, r.stderr).toBe(0);
		expect(h.callsOf("apt-get").join("\n")).toContain("dropbear-initramfs");
	});

	test("the phrase is `encrypt this disk in place`: anything else changes nothing", () => {
		ready();
		for (const wrong of ["", "yes\n", "Encrypt this disk in place\n"]) {
			expect(encrypt(wrong).status).toBe(1);
		}
		expect(h.journal()?.step).toBe("split-finished");
		expect(h.exists("etc/neo/preboot.conf")).toBe(false);
		expect(h.callsOf("update-initramfs")).toEqual([]);
	});

	test("the check runs again: /boot still a folder of / is refused before the phrase is asked", () => {
		ready();
		h.rc("findmnt", "-no SOURCE /boot", 1);
		h.out("findmnt", "-no SOURCE /boot", "");
		const r = encrypt();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("problem:");
		expect(r.stdout + r.stderr).not.toContain("Type exactly");
		expect(h.exists("etc/neo/preboot.conf")).toBe(false);
	});

	test("a host that never needed the split (a /boot of its own, no record) can encrypt", () => {
		ready();
		h.remove("boot/efi/EFI/neod/inplace.json");
		const r = encrypt();
		expect(r.status, r.stderr).toBe(0);
		expect(h.journal()?.step).toBe("encrypt-requested");
	});

	test("an unfinished split blocks it", () => {
		ready({ step: "split-done" });
		h.out("findmnt", "-no SOURCE /boot", "/dev/sda3\n");
		const r = encrypt();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("earlier in-place run is not finished");
	});

	test("shrink32 is set when the file system is bigger than the partition minus 32 MiB", () => {
		ready();
		h.out(
			"tune2fs",
			`-l ${ROOT_DEV}`,
			`Block size: ${BLOCK_SIZE}\nBlock count: ${(ROOT_SECTORS * 512) / BLOCK_SIZE}\n`,
		);
		expect(encrypt().status).toBe(0);
		expect(h.journal()?.shrink32).toBe("true");
	});

	test("a failed image build withdraws the request: no config, no record, the images built again", () => {
		ready();
		h.rc("update-initramfs", "-u -k all", 1, 0);
		const r = encrypt();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("withdrawn");
		expect(h.exists("etc/neo/preboot.conf")).toBe(false);
		expect(h.journal()).toBeNull();
		expect(h.callsOf("update-initramfs")).toEqual(["-u -k all", "-u -k all"]);
	});

	// a real listing has thousands of lines: under pipefail `lsinitramfs | grep -q` fails once grep stops at its match
	test("a long image listing is read to its end: the request stands", () => {
		ready();
		h.out(
			"lsinitramfs",
			h.path(`boot/initrd.img-${KERNEL}`),
			`${listing()}${"usr/lib/filler\n".repeat(100_000)}`,
		);
		const r = encrypt();
		expect(r.status, r.stderr).toBe(0);
		expect(h.journal()).toMatchObject({ step: "encrypt-requested" });
	});

	test("an image without the unlock program or the script withdraws it too", () => {
		ready();
		h.out(
			"lsinitramfs",
			h.path(`boot/initrd.img-${KERNEL}`),
			"neo-preboot/inplace-boot.sh\n",
		);
		const r = encrypt();
		expect(r.status).toBe(1);
		expect(h.exists("etc/neo/preboot.conf")).toBe(false);
		expect(h.journal()).toBeNull();
	});

	test("an image that does not pass the allow-list check withdraws it", () => {
		ready();
		h.out(
			"lsinitramfs",
			h.path(`boot/initrd.img-${KERNEL}`),
			`${listing()}etc/neo/neo.env\n`,
		);
		expect(encrypt().status).toBe(1);
		expect(h.exists("etc/neo/preboot.conf")).toBe(false);
	});

	test("a second request while one is armed is refused (preboot.conf exists)", () => {
		ready();
		expect(encrypt().status).toBe(0);
		const r = encrypt();
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("neo-preboot inplace cancel");
	});

	describe("cancel", () => {
		test("takes the config and the record away while the partition is not LUKS, and builds the images without them", () => {
			ready();
			expect(encrypt().status).toBe(0);
			h.rc(
				"cryptsetup",
				`isLuks -- ${h.path(`dev/disk/by-partuuid/${ROOT_PARTUUID}`)}`,
				1,
			);
			h.resetCalls();
			const r = h.run(["inplace", "cancel"]);
			expect(r.status, r.stderr).toBe(0);
			expect(h.exists("etc/neo/preboot.conf")).toBe(false);
			expect(h.journal()).toBeNull();
			expect(h.callsOf("update-initramfs")).toEqual(["-u -k all"]);
		});
		test("never once the partition is LUKS", () => {
			ready();
			expect(encrypt().status).toBe(0);
			h.rc(
				"cryptsetup",
				`isLuks -- ${h.path(`dev/disk/by-partuuid/${ROOT_PARTUUID}`)}`,
				0,
			);
			const r = h.run(["inplace", "cancel"]);
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("encrypted already");
			expect(h.exists("etc/neo/preboot.conf")).toBe(true);
		});
		test("not for another step", () => {
			ready();
			h.putJournal({ version: 1, step: "split-finished" });
			expect(h.run(["inplace", "cancel"]).status).toBe(1);
		});
	});
});

// ------------------------------------------------------------------------------------------------------------------ the unlock environment

describe("the encryption in the unlock environment", () => {
	let u: Initramfs;
	const setup = (
		step = "encrypt-requested",
		extra: Record<string, string | number | boolean> = {},
	) => {
		h = new InplaceHost({ bootSeparate: true });
		u = new Initramfs(h, { step, extra: { shrink32: false, ...extra } });
		// after the split: the file system is 32 MiB smaller than the partition
		u.setBlocks((ROOT_SECTORS * 512 - 32 * 1024 * 1024) / BLOCK_SIZE);
	};
	const modeFile = () => join(u.runDir, "mode");
	const resumeKey = () => join(u.runDir, "resume.key");
	const D = () => u.rootDevPath;

	describe("run: what this boot is", () => {
		test("a plain ext4 with the file system of the request waits for its password: the mode file says so, privately", () => {
			setup();
			const r = u.boot();
			expect(r.status, r.stderr).toBe(0);
			expect(readFileSync(modeFile(), "utf8")).toBe("set-password\n");
			expect(statSync(modeFile()).mode & 0o777).toBe(0o600);
			expect(u.journal().step).toBe("encrypt-requested");
			expect(h.callsOf("e2fsck")).toEqual([]);
			expect(h.callsOf("cryptsetup")).toEqual([`isLuks -- ${D()}`]);
		});
		test("encrypt-initializing on a partition that is still plain asks again (the cut was before the header)", () => {
			setup("encrypt-initializing");
			u.boot();
			expect(readFileSync(modeFile(), "utf8")).toBe("set-password\n");
			expect(u.journal().step).toBe("encrypt-initializing");
		});
		test("encrypt-initializing on a LUKS partition (the cut was after the header): the record moves on, the normal unlock", () => {
			setup("encrypt-initializing");
			u.setLuks();
			u.boot();
			expect(u.journal().step).toBe("encrypt-running");
			expect(h.exists("run/neo-preboot/mode")).toBe(false);
		});
		test("encrypt-running on a LUKS partition: nothing but the normal unlock", () => {
			setup("encrypt-running");
			u.setLuks();
			u.boot();
			expect(u.journal().step).toBe("encrypt-running");
			expect(h.exists("run/neo-preboot/mode")).toBe(false);
		});
		test("a LUKS partition at encrypt-requested is left alone", () => {
			setup();
			u.setLuks();
			u.boot();
			expect(u.journal().step).toBe("encrypt-requested");
			expect(h.exists("run/neo-preboot/mode")).toBe(false);
		});
		test("encrypt-running on a partition that is not LUKS: nothing is done, nothing is asked", () => {
			setup("encrypt-running");
			const r = u.boot();
			expect(r.stderr).toContain("nothing is done");
			expect(h.exists("run/neo-preboot/mode")).toBe(false);
			expect(u.journal().step).toBe("encrypt-running");
		});
		test("cryptsetup that cannot tell: nothing", () => {
			setup();
			h.rc("cryptsetup", `isLuks -- ${D()}`, 4);
			u.boot();
			expect(h.exists("run/neo-preboot/mode")).toBe(false);
			expect(u.journal().step).toBe("encrypt-requested");
		});
		describe("the one-time code of the request", () => {
			const HASH = `sha256:${"0123456789abcdef".repeat(4)}`;
			const codeFile = () => join(u.runDir, "code.hash");
			test("its hash is handed to the unlock program next to the mode file: root-only, and the mode never exists without it", () => {
				setup("encrypt-requested", { codeHash: HASH });
				expect(u.boot().status).toBe(0);
				expect(readFileSync(codeFile(), "utf8")).toBe(`${HASH}\n`);
				expect(statSync(codeFile()).mode & 0o777).toBe(0o600);
				expect(readFileSync(modeFile(), "utf8")).toBe("set-password\n");
			});
			test("a record without a valid hash leaves no file, and the host still waits (the console can set the password); it says so", () => {
				for (const bad of [
					undefined,
					"sha256:abc",
					`sha256:${"0123456789ABCDEF".repeat(4)}`,
					`md5:${"0123456789abcdef".repeat(4)}`,
					`sha256:${"0123456789abcdef".repeat(4)}0`,
				]) {
					setup(
						"encrypt-requested",
						bad === undefined ? {} : { codeHash: bad },
					);
					const r = u.boot();
					expect(r.status, String(bad)).toBe(0);
					expect(h.exists("run/neo-preboot/code.hash"), String(bad)).toBe(
						false,
					);
					expect(readFileSync(modeFile(), "utf8")).toBe("set-password\n");
					expect(r.stderr).toContain("only the console can set the password");
					h.cleanup();
				}
			});
			test("a stale hash file of an earlier try is removed when the record has none", () => {
				setup("encrypt-requested");
				h.put("run/neo-preboot/code.hash", `${HASH}\n`, 0o600);
				expect(u.boot().status).toBe(0);
				expect(h.exists("run/neo-preboot/code.hash")).toBe(false);
			});
			test("the hash file is gone once the encryption started, and once it was refused", () => {
				setup("encrypt-requested", { codeHash: HASH });
				expect(u.boot().status).toBe(0);
				expect(u.boot("encrypt-run", { input: `${PASSWORD}\n` }).status).toBe(
					0,
				);
				expect(h.exists("run/neo-preboot/code.hash")).toBe(false);
				h.cleanup();
				setup("encrypt-requested", { codeHash: HASH });
				expect(u.boot().status).toBe(0);
				h.rc("e2fsck", `-fp ${D()}`, 4);
				expect(u.boot("encrypt-run", { input: `${PASSWORD}\n` }).status).toBe(
					3,
				);
				expect(h.exists("run/neo-preboot/code.hash")).toBe(false);
			});
			test("the hash is in the record and never in a log line", () => {
				setup("encrypt-requested", { codeHash: HASH });
				const r = u.boot();
				expect(r.stderr + r.stdout).not.toContain("0123456789abcdef");
			});
		});
		test("another file system UUID: encrypt-refused, no mode", () => {
			setup();
			h.out(
				"blkid",
				`-s UUID -o value ${D()}`,
				"00000000-1111-2222-3333-444444444444\n",
			);
			u.boot();
			expect(u.journal().step).toBe("encrypt-refused");
			expect(u.journal().reason).toMatch(/does not carry the ext4 file system/);
			expect(h.exists("run/neo-preboot/mode")).toBe(false);
		});
		test("a mounted partition: refused", () => {
			setup();
			h.put(
				"proc/mounts",
				`${realpathSync(join(h.root, "dev/sda2"))} / ext4 rw 0 0\n`,
			);
			u.boot();
			expect(u.journal().step).toBe("encrypt-refused");
		});
	});

	describe("encrypt-run: the password on stdin", () => {
		const run = (pw = `${PASSWORD}\n`) => u.boot("encrypt-run", { input: pw });

		test("fsck, then `cryptsetup reencrypt --init-only` with the password on stdin only, the record in order, the resume key", () => {
			setup();
			const r = run();
			expect(r.status, r.stderr).toBe(0);
			expect(h.callsOf("e2fsck")).toEqual([`-fp ${D()}`]);
			// the exact argv: the LUKS parameters of common.sh, the 32 MiB reduction, the mapper name as the third argument
			const re = h
				.callsOf("cryptsetup")
				.filter((c) => c.startsWith("reencrypt"));
			expect(re).toEqual([
				`reencrypt --encrypt ${LUKS_ARGS} --init-only --reduce-device-size 32m --key-file=- ${D()} neo-root`,
			]);
			// the password reached cryptsetup's stdin exactly (no newline) and nowhere else
			expect(h.stdin("cryptsetup", 2)).toBe(PASSWORD);
			expect(h.calls().join("\n")).not.toContain("CANARY");
			// the record was encrypt-initializing when cryptsetup ran, and is encrypt-running after
			expect(
				readFileSync(join(h.state, "journal-at-reencrypt"), "utf8"),
			).toContain('"step":"encrypt-initializing"');
			expect(u.journal().step).toBe("encrypt-running");
			// the one place a password is kept: tmpfs, 0600, the bytes of the password and no more
			expect(readFileSync(resumeKey(), "utf8")).toBe(PASSWORD);
			expect(statSync(resumeKey()).mode & 0o777).toBe(0o600);
			expect(statSync(u.runDir).mode & 0o777).toBe(0o700);
			// the ESP is unmounted again
			expect(h.callsOf("umount").length).toBe(h.callsOf("mount").length);
		});

		test("the LUKS parameters are the ones of CONV_LUKS_ARGS in common.sh", () => {
			const common = readFileSync(
				join(process.cwd(), "install/tools/state-lock/common.sh"),
				"utf8",
			);
			const m = /^CONV_LUKS_ARGS=\((.*)\)$/m.exec(common);
			expect(m?.[1]).toBe(LUKS_ARGS);
			expect(
				readFileSync(
					join(process.cwd(), "install/preboot/inplace-boot.sh"),
					"utf8",
				),
			).toContain(`LUKS_ARGS="${LUKS_ARGS}"`);
		});

		test("the file system is shrunk first only when it is bigger than the partition minus 32 MiB", () => {
			setup("encrypt-requested", { shrink32: true });
			u.setBlocks((ROOT_SECTORS * 512) / BLOCK_SIZE);
			expect(run().status).toBe(0);
			const target = (ROOT_SECTORS * 512 - 32 * 1024 * 1024) / BLOCK_SIZE;
			expect(h.callsOf("resize2fs")).toEqual([`${D()} ${target}`]);
			const order = h.calls().map((c) => c.split(" ")[0]);
			expect(order.indexOf("e2fsck")).toBeLessThan(order.indexOf("resize2fs"));
			expect(order.indexOf("resize2fs")).toBeLessThan(
				order.indexOf("cryptsetup", order.indexOf("e2fsck") + 1),
			);
			expect(
				h.calls().findIndex((c) => c.startsWith("cryptsetup reencrypt")),
			).toBeGreaterThan(h.calls().findIndex((c) => c.startsWith("resize2fs")));
			// without the flag, but with a file system that is too big, it is still shrunk (the state decides, not the flag)
			h.cleanup();
			setup("encrypt-requested", { shrink32: false });
			u.setBlocks((ROOT_SECTORS * 512) / BLOCK_SIZE);
			expect(run().status).toBe(0);
			expect(h.callsOf("resize2fs")).toEqual([`${D()} ${target}`]);
			// and not at all when it fits
			h.cleanup();
			setup("encrypt-requested", { shrink32: true });
			expect(run().status).toBe(0);
			expect(h.callsOf("resize2fs")).toEqual([]);
		});

		test("a failed resize2fs: nothing is encrypted, the refusal is written with its reason, exit 3 (a plain boot, no new prompt)", () => {
			setup();
			u.setBlocks((ROOT_SECTORS * 512) / BLOCK_SIZE);
			h.rc("resize2fs", "default", 1);
			const r = run();
			expect(r.status).toBe(3);
			expect(r.stderr).toContain("refused");
			expect(
				h.callsOf("cryptsetup").filter((c) => c.startsWith("reencrypt")),
			).toEqual([]);
			expect(u.journal().step).toBe("encrypt-refused");
			expect(u.journal().reason).toMatch(/resize2fs failed/);
			expect(h.exists("run/neo-preboot/resume.key")).toBe(false);
			// the file system is repaired after the failed shrink, and the ESP is let go
			expect(h.callsOf("e2fsck")).toEqual([`-fp ${D()}`, `-fy ${D()}`]);
			expect(h.callsOf("umount").length).toBe(h.callsOf("mount").length);
		});

		test("e2fsck that could not repair everything: refused with the reason, nothing is encrypted", () => {
			setup();
			h.rc("e2fsck", `-fp ${D()}`, 4);
			const r = run();
			expect(r.status).toBe(3);
			expect(
				h.callsOf("cryptsetup").filter((c) => c.startsWith("reencrypt")),
			).toEqual([]);
			expect(u.journal().step).toBe("encrypt-refused");
			expect(u.journal().reason).toMatch(/e2fsck found errors .*exit 4/);
		});

		test("a size that cannot be read: refused", () => {
			setup();
			h.out("tune2fs", `-l ${D()}`, "nothing useful\n");
			const r = run();
			expect(r.status).toBe(3);
			expect(u.journal().step).toBe("encrypt-refused");
			expect(u.journal().reason).toMatch(/cannot be read/);
			expect(
				h.callsOf("cryptsetup").filter((c) => c.startsWith("reencrypt")),
			).toEqual([]);
		});

		test("a failing cryptsetup on a partition that is still plain: refused, no resume key, no password anywhere", () => {
			setup();
			h.rc(
				"cryptsetup",
				`reencrypt --encrypt ${LUKS_ARGS} --init-only --reduce-device-size 32m --key-file=- ${D()} neo-root`,
				1,
			);
			const r = run();
			expect(r.status).toBe(3);
			expect(u.journal().step).toBe("encrypt-refused");
			expect(u.journal().reason).toMatch(/cryptsetup could not start/);
			expect(h.exists("run/neo-preboot/resume.key")).toBe(false);
			expect(r.stderr + r.stdout).not.toContain("CANARY");
			expect(readFileSync(u.journalFile, "utf8")).not.toContain("CANARY");
		});

		test("a failing cryptsetup that left a LUKS header: exit 1 (the unlock program takes the normal unlock), the record is not refused", () => {
			setup();
			h.rc(
				"cryptsetup",
				`reencrypt --encrypt ${LUKS_ARGS} --init-only --reduce-device-size 32m --key-file=- ${D()} neo-root`,
				1,
			);
			// the third call of cryptsetup is the look at the partition after the failed one: the header is there
			h.rc("cryptsetup", `isLuks -- ${D()}`, 1, 1, 0);
			const r = run();
			expect(r.status).toBe(1);
			// the volume is LUKS and the unlock program runs at once: the record moves on, or the background unit would find no pass to run and fail
			// every 30 seconds until the next boot
			expect(u.journal().step).toBe("encrypt-running");
		});

		test("a refusal ends it: the next boot asks nothing (no mode file), however often it boots", () => {
			setup();
			h.rc("e2fsck", `-fp ${D()}`, 4);
			expect(run().status).toBe(3);
			for (let i = 0; i < 3; i++) {
				expect(u.boot().status).toBe(0);
				expect(h.exists("run/neo-preboot/mode")).toBe(false);
				expect(u.journal().step).toBe("encrypt-refused");
			}
		});

		test("a re-entry after a cut shrink repairs with -fy: the same call that failed with -fp goes through", () => {
			setup("encrypt-requested", { shrink32: true });
			u.setBlocks((ROOT_SECTORS * 512) / BLOCK_SIZE);
			h.cut("before", "resize2fs");
			// the first run is cut before the shrink: the record already says encrypt-initializing
			expect(u.boot("encrypt-run", { input: `${PASSWORD}\n` }).signal).toBe(
				"SIGKILL",
			);
			h.clearCuts();
			expect(u.journal().step).toBe("encrypt-initializing");
			// after a cut resize2fs `e2fsck -fp` does not pass (exit 4); `-fy` does
			h.rc("e2fsck", `-fp ${D()}`, 4);
			expect(u.boot().status).toBe(0);
			expect(readFileSync(modeFile(), "utf8")).toBe("set-password\n");
			h.resetCalls();
			const r = u.boot("encrypt-run", { input: `${PASSWORD}\n` });
			expect(r.status, r.stderr).toBe(0);
			expect(h.callsOf("e2fsck")).toEqual([`-fy ${D()}`]);
			expect(u.journal().step).toBe("encrypt-running");
		});
		test("without a password, with an empty one, or at another step: nothing runs", () => {
			setup();
			expect(run("").status).toBe(3);
			expect(run("\n").status).toBe(3);
			expect(h.callsOf("e2fsck")).toEqual([]);
			h.cleanup();
			setup("encrypt-running");
			expect(run().status).toBe(3);
			expect(h.callsOf("e2fsck")).toEqual([]);
			expect(u.journal().step).toBe("encrypt-running");
			h.cleanup();
			setup("split-requested");
			expect(run().status).toBe(3);
		});

		test("a partition that is LUKS already is never encrypted again", () => {
			setup();
			u.setLuks();
			expect(run().status).toBe(1);
			expect(
				h.callsOf("cryptsetup").filter((c) => c.startsWith("reencrypt")),
			).toEqual([]);
		});

		test("the second request in one boot is refused (the record has moved on)", () => {
			setup();
			expect(run().status).toBe(0);
			h.resetCalls();
			expect(run().status).toBe(3);
			expect(
				h.callsOf("cryptsetup").filter((c) => c.startsWith("reencrypt")),
			).toEqual([]);
			expect(u.journal().step).toBe("encrypt-running");
		});

		test("a password with a backslash and spaces arrives unchanged", () => {
			setup();
			const odd = "pa\\ss  word with 'quotes' and $dollar";
			expect(run(`${odd}\n`).status).toBe(0);
			expect(h.stdin("cryptsetup", 2)).toBe(odd);
			expect(readFileSync(resumeKey(), "utf8")).toBe(odd);
		});
	});

	describe("a power cut, then the boot again", () => {
		test("before cryptsetup: still plain, the password is asked again, and the second try encrypts", () => {
			setup();
			h.cut("before", "cryptsetup", 2);
			const first = u.boot("encrypt-run", { input: `${PASSWORD}\n` });
			expect(first.signal).toBe("SIGKILL");
			h.clearCuts();
			expect(u.journal().step).toBe("encrypt-initializing");
			expect(h.exists("run/neo-preboot/resume.key")).toBe(false);
			// the next boot
			expect(u.boot().status).toBe(0);
			expect(readFileSync(modeFile(), "utf8")).toBe("set-password\n");
			expect(
				u.boot("encrypt-run", { input: "another password 123\n" }).status,
			).toBe(0);
			expect(u.journal().step).toBe("encrypt-running");
			expect(readFileSync(resumeKey(), "utf8")).toBe("another password 123");
		});
		test("after cryptsetup wrote the header, before the record moved on: the boot finds LUKS and goes the normal way", () => {
			setup();
			h.cut("after", "cryptsetup", 2);
			const first = u.boot("encrypt-run", { input: `${PASSWORD}\n` });
			expect(first.signal).toBe("SIGKILL");
			h.clearCuts();
			expect(u.journal().step).toBe("encrypt-initializing");
			// no resume key was written (tmpfs is gone with the power anyway): the unlock opener writes it when the password is typed
			expect(u.boot().status).toBe(0);
			expect(u.journal().step).toBe("encrypt-running");
			expect(h.exists("run/neo-preboot/mode")).toBe(false);
		});
		test("a cut during the shrink: the partition is plain, the file system is fsck'd and shrunk again", () => {
			setup();
			u.setBlocks((ROOT_SECTORS * 512) / BLOCK_SIZE);
			h.cut("before", "resize2fs");
			expect(u.boot("encrypt-run", { input: `${PASSWORD}\n` }).signal).toBe(
				"SIGKILL",
			);
			h.clearCuts();
			expect(u.boot().status).toBe(0);
			expect(u.boot("encrypt-run", { input: `${PASSWORD}\n` }).status).toBe(0);
			expect(h.callsOf("e2fsck").length).toBe(2);
			expect(u.journal().step).toBe("encrypt-running");
		});
	});

	test("the ESP's record is only ever written through the journal helpers: no password in it", () => {
		setup();
		expect(u.boot("encrypt-run", { input: `${PASSWORD}\n` }).status).toBe(0);
		expect(readFileSync(u.journalFile, "utf8")).not.toContain("CANARY");
	});
});

// ------------------------------------------------------------------------------------------------------------------ the age of an armed request

describe("an armed request is not run when it is older than 24 hours", () => {
	const HOUR = 3_600_000;
	let u: Initramfs;
	const setup = (step: string, at: number | null, extra = {}) => {
		h = new InplaceHost({ bootSeparate: true });
		u = new Initramfs(h, { step, extra: { shrink32: false, ...extra } });
		if (at !== null) u.setJournal(step, { shrink32: false, at, ...extra });
		u.setBlocks((ROOT_SECTORS * 512 - 32 * 1024 * 1024) / BLOCK_SIZE);
	};
	const untouched = () => {
		for (const c of ["resize2fs", "sfdisk", "mkfs.ext4", "wipefs", "partx"])
			expect(h.callsOf(c), c).toEqual([]);
		expect(
			h.callsOf("cryptsetup").filter((c) => c.startsWith("reencrypt")),
		).toEqual([]);
	};

	test("the limit is a constant: 24 hours", () => {
		expect(
			readFileSync(
				join(process.cwd(), "install/preboot/inplace-boot.sh"),
				"utf8",
			),
		).toContain("IB_MAX_AGE_S=86400");
	});

	test("encrypt-requested, 25 hours old: refused with the reason, no set-password mode, nothing run", () => {
		setup("encrypt-requested", Date.now() - 25 * HOUR);
		const r = u.boot();
		expect(r.status, r.stderr).toBe(0);
		expect(u.journal().step).toBe("encrypt-refused");
		expect(u.journal().reason).toMatch(
			/older than 24 hours \(run the command again\)/,
		);
		expect(h.exists("run/neo-preboot/mode")).toBe(false);
		untouched();
	});

	test("encrypt-requested, 23 hours old: still armed, the host waits for its password", () => {
		setup("encrypt-requested", Date.now() - 23 * HOUR);
		expect(u.boot().status).toBe(0);
		expect(u.journal().step).toBe("encrypt-requested");
		expect(readFileSync(join(u.runDir, "mode"), "utf8")).toBe("set-password\n");
	});

	test("a password typed after the wait turned 24 hours old is refused too (the request aged at the prompt)", () => {
		setup("encrypt-requested", Date.now() - 23 * HOUR);
		expect(u.boot().status).toBe(0);
		// the record is now older than the limit, as if the host had waited at the prompt
		u.setJournal("encrypt-requested", {
			shrink32: false,
			at: Date.now() - 25 * HOUR,
		});
		const r = u.boot("encrypt-run", { input: `${PASSWORD}\n` });
		expect(r.status).toBe(3);
		expect(u.journal().step).toBe("encrypt-refused");
		expect(u.journal().reason).toMatch(/older than 24 hours/);
		untouched();
		expect(r.stderr + r.stdout).not.toContain("CANARY");
	});

	test("split-requested, 25 hours old: split-refused before any disk is looked at", () => {
		setup("split-requested", Date.now() - 25 * HOUR);
		const r = u.boot();
		expect(r.status, r.stderr).toBe(0);
		expect(u.journal().step).toBe("split-refused");
		expect(u.journal().reason).toMatch(/older than 24 hours/);
		expect(h.callsOf("e2fsck")).toEqual([]);
		untouched();
	});

	test("split-requested, 23 hours old: runs", () => {
		setup("split-requested", Date.now() - 23 * HOUR);
		expect(u.boot().status).toBe(0);
		expect(u.journal().step).toBe("split-done");
	});

	test("a step that is under way is never refused for its age", () => {
		// (the split after a cut, days later, is in preboot-inplace-split.test.ts)
		// the encryption after a cut before the header
		setup("encrypt-initializing", Date.now() - 72 * HOUR);
		expect(u.boot().status).toBe(0);
		expect(u.journal().step).toBe("encrypt-initializing");
		expect(readFileSync(join(u.runDir, "mode"), "utf8")).toBe("set-password\n");
	});

	test("a record without a time, or with a time far in the future (a clock that is behind), is refused", () => {
		setup("encrypt-requested", Date.now() + 5 * HOUR);
		u.boot();
		expect(u.journal().step).toBe("encrypt-refused");
		expect(u.journal().reason).toMatch(/clock of this host is behind/);
		h.cleanup();
		setup("encrypt-requested", null, {});
		// remove `at` from the record
		const text = readFileSync(u.journalFile, "utf8").replace(/,"at":\d+/, "");
		writeFileSync(u.journalFile, text);
		u.boot();
		expect(u.journal().step).toBe("encrypt-refused");
		expect(u.journal().reason).toMatch(/no valid time/);
	});

	test("a LUKS partition at an old encrypt-requested is left alone (nothing to refuse)", () => {
		setup("encrypt-requested", Date.now() - 48 * HOUR);
		u.setLuks();
		u.boot();
		expect(u.journal().step).toBe("encrypt-requested");
	});
});
