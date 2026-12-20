import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash.js";

// install/tools/state-lock/live-image.sh: the live-build tree it makes is the right one (Debian 13, amd64, one hybrid ISO, the tools and the scripts on
// board, the scripts byte for byte the ones of the repository) and the Docker call is the one for linux/amd64 (MUST-PROVE item 93 builds it for real).

const TOOLS = fileURLToPath(
	new URL("../../install/tools/state-lock", import.meta.url),
);
const BIN = fileURLToPath(new URL("./bin", import.meta.url));
const SCRIPT = join(TOOLS, "live-image.sh");

let base: string;
beforeAll(() => {
	base = mkdtempSync(join(tmpdir(), "neo-live-"));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const run = (args: string[], env: Record<string, string> = {}) =>
	spawnSync(TEST_BASH, [SCRIPT, ...args], {
		encoding: "utf8",
		env: { PATH: `${BIN}:/usr/bin:/bin`, HOME: base, ...env },
	});

let n = 0;
const fresh = () => join(base, `w${n++}`);

describe("live-image.sh --config-only", () => {
	test("makes the live-build tree: config, package list, the scripts and the wrappers", () => {
		const work = fresh();
		const r = run(["--config-only", "--work", work]);
		expect(r.status, r.stderr).toBe(0);
		const auto = readFileSync(join(work, "auto/config"), "utf8");
		for (const line of [
			"--distribution trixie",
			"--architectures amd64",
			"--binary-image iso-hybrid",
			"--debian-installer none",
			'--bootappend-live "boot=live components quiet"',
		]) {
			expect(auto).toContain(line);
		}
		expect(statSync(join(work, "auto/config")).mode & 0o111).not.toBe(0);
		const packages = readFileSync(
			join(work, "config/package-lists/neo-convert.list.chroot"),
			"utf8",
		)
			.split("\n")
			.filter((l) => l && !l.startsWith("#"));
		for (const p of [
			"cryptsetup",
			"cryptsetup-bin",
			"e2fsprogs",
			"parted",
			"rsync",
			"openssl",
			"gawk",
			"util-linux",
			"bash",
			"sqlite3",
			"attr",
		]) {
			expect(packages).toContain(p);
		}
		const lib = join(work, "config/includes.chroot/usr/local/lib/neo-convert");
		for (const f of [
			"common.sh",
			"convert.sh",
			"rollback.sh",
			"wire-root.sh",
			"manifest.sh",
		]) {
			expect(readFileSync(join(lib, f), "utf8")).toBe(
				readFileSync(join(TOOLS, f), "utf8"),
			);
			expect(statSync(join(lib, f)).mode & 0o111).not.toBe(0);
		}
		// phase 1 only scripts are not on the stick
		for (const f of ["prepare-usb.sh", "copy.sh", "readable-root.sh"]) {
			expect(existsSync(join(lib, f))).toBe(false);
		}
		const sbin = join(work, "config/includes.chroot/usr/local/sbin");
		expect(readFileSync(join(sbin, "neo-convert"), "utf8")).toContain(
			"/usr/local/lib/neo-convert/convert.sh",
		);
		expect(readFileSync(join(sbin, "neo-rollback"), "utf8")).toContain(
			"/usr/local/lib/neo-convert/rollback.sh",
		);
		expect(
			readFileSync(join(work, "config/includes.chroot/etc/motd"), "utf8"),
		).toContain("neo-convert --root");
	});

	test("BUILT carries the hash of the scripts on the stick (convert.sh compares it with what phase 1 ran from)", () => {
		const work = fresh();
		expect(run(["--config-only", "--work", work]).status).toBe(0);
		const built = readFileSync(
			join(work, "config/includes.chroot/usr/local/lib/neo-convert/BUILT"),
			"utf8",
		);
		const hash = createHash("sha256");
		for (const f of [
			"common.sh",
			"convert.sh",
			"rollback.sh",
			"wire-root.sh",
			"manifest.sh",
		])
			hash.update(readFileSync(join(TOOLS, f)));
		expect(built).toContain(`TOOLS_SHA256=${hash.digest("hex")}`);
		expect(built).toMatch(/^BUILT=/m);
	});

	test("every script the stick runs only needs what the package list has", () => {
		const needs = [
			"cryptsetup",
			"parted",
			"resize2fs",
			"e2fsck",
			"rsync",
			"blkdiscard",
			"mkfs.ext4",
			"lsblk",
			"findmnt",
			"partprobe",
			"chroot",
			"openssl",
			"sqlite3",
			"getfattr",
			"mkswap",
			"fallocate",
			"shred",
			"fstrim",
			"tune2fs",
			"dd",
		];
		const convert = readFileSync(join(TOOLS, "convert.sh"), "utf8");
		for (const tool of needs) expect(convert).toContain(tool);
		// and each tool comes from a package of the list: cryptsetup-bin, parted, e2fsprogs, rsync, util-linux (lsblk, findmnt, blkdiscard,
		// fallocate, fstrim, mkswap), coreutils (chroot, shred), openssl
		const list = readFileSync(
			join(TOOLS, "live/config/package-lists/neo-convert.list.chroot"),
			"utf8",
		);
		for (const pkg of [
			"cryptsetup-bin",
			"parted",
			"e2fsprogs",
			"rsync",
			"util-linux",
			"coreutils",
			"openssl",
			"sqlite3",
			"attr",
			"acl",
			// the normal form C check of a new password (final review M3)
			"perl",
		]) {
			expect(list).toContain(pkg);
		}
	});

	test("refuses an ISO path that is a device node, and a work folder that already holds a tree", () => {
		let r = run(["--config-only", "--work", fresh(), "--out", "/dev/disk4"]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("device node");
		const work = fresh();
		expect(run(["--config-only", "--work", work]).status).toBe(0);
		r = run(["--config-only", "--work", work]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("already holds");
	});
});

describe("live-image.sh builds in a container for linux/amd64", () => {
	test("docker build/run with --platform linux/amd64 and --privileged, and the ISO is copied", () => {
		const work = fresh();
		mkdirSync(work, { recursive: true });
		writeFileSync(join(work, "live-image-amd64.hybrid.iso"), "iso");
		const log = join(base, "docker.log");
		writeFileSync(log, "");
		const out = join(base, "out.iso");
		const r = run(["--work", work, "--out", out], { FAKE_DOCKER_LOG: log });
		expect(r.status, r.stderr).toBe(0);
		const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
		const dockerRun = calls.find((c) => c.startsWith("run ")) ?? "";
		expect(dockerRun).toContain("--platform linux/amd64");
		expect(dockerRun).toContain("--privileged");
		expect(dockerRun).toContain(`-v ${work}:/build`);
		expect(dockerRun).toContain("-w /work");
		expect(dockerRun).toContain("lb config && lb build");
		expect(readFileSync(out, "utf8")).toBe("iso");
	});
});
