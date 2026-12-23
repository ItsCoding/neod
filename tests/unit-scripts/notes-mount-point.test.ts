import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

// notes_mount_point_mounted and ensure_notes_mount_point of install/lib.sh (install stage 20 and verify.sh). With the owner's
// NAS share chosen, neo-helper's bind is mounted ON /var/lib/neonotesnas: the folder there is the NAS's root folder, which root
// cannot chown over NFS all_squash, so stage 20 must leave the mount point alone while something is mounted on it. `install`
// is a shell function here that records its arguments (or fails), the mount table is a file (NEO_MOUNTINFO).
const lib = join(import.meta.dirname, "..", "..", "install", "lib.sh");

const NFS =
	"192.168.1.248:/volume1/neo-host/neo-notes rw,vers=3,rsize=524288,wsize=524288,namlen=255,hard,nolock,proto=tcp,timeo=150,retrans=3,sec=sys,mountaddr=192.168.1.248,mountvers=3,mountport=52433,mountproto=tcp,local_lock=all,addr=192.168.1.248";
// Real lines of the NUC. Host namespace:
const HOST = `120 29 0:60 / /var/lib/neonotesnas rw,nosuid,nodev,noexec,relatime shared:384 - nfs ${NFS}`;
// Inside neo's namespace the path shows three stacked entries (the ext4 bind of ReadWritePaths, then the NFS mount twice):
const NEO_NAMESPACE = [
	"914 435 8:2 /var/lib/neonotesnas /var/lib/neonotesnas rw,nosuid,relatime shared:354 master:1 - ext4 /dev/sda2 rw,errors=remount-ro",
	`435 602 0:60 / /var/lib/neonotesnas rw,nosuid,nodev,noexec,relatime shared:296 master:384 - nfs ${NFS}`,
	`436 914 0:60 / /var/lib/neonotesnas rw,nosuid,nodev,noexec,relatime shared:660 master:384 - nfs ${NFS}`,
].join("\n");
const OTHER = [
	"29 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw,errors=remount-ro",
	"31 29 0:25 / /var/lib/neonotesnas2 rw - ext4 /dev/sdb1 rw",
	"32 29 0:26 / /var/lib/neonotesnas/inner rw - ext4 /dev/sdb2 rw",
	"33 29 0:27 / /srv/var/lib/neonotesnas rw - ext4 /dev/sdb3 rw",
].join("\n");

let dir = "";
let table = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-notes-mp-"));
	table = join(dir, "mountinfo");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(mountinfo: string | null, installFails = false) {
	if (mountinfo !== null) writeFileSync(table, `${mountinfo}\n`);
	const installFn = installFails
		? 'install() { echo "install $*" >> \'' +
			join(dir, "calls") +
			"'; echo \"install: cannot change owner and permissions of '/var/lib/neonotesnas': Operation not permitted\" >&2; return 1; }"
		: `install() { echo "install $*" >> '${join(dir, "calls")}'; }`;
	const r = spawnSync(
		"bash",
		[
			"-c",
			`set -e; . '${lib}'; ${installFn}; export NEO_MOUNTINFO='${table}'; ensure_notes_mount_point; echo finished`,
		],
		{ encoding: "utf8" },
	);
	let calls = "";
	try {
		calls = readFileSync(join(dir, "calls"), "utf8");
	} catch {
		calls = "";
	}
	return { ...r, calls };
}

describe("ensure_notes_mount_point", () => {
	test("the share is mounted (host table): install is not run, the upgrade goes on", () => {
		const r = run(HOST);
		expect(r.calls).toBe("");
		expect(r.stdout).toContain("left as it is");
		expect(r.stdout).toContain("finished");
		expect(r.status).toBe(0);
	});

	test("the stacked entries of neod's namespace count as mounted", () => {
		const r = run(NEO_NAMESPACE);
		expect(r.calls).toBe("");
		expect(r.stdout).toContain("finished");
	});

	test("nothing mounted there (also near-misses: a sibling, a child, a longer path): the folder is made with the root-owned mode", () => {
		const r = run(OTHER);
		expect(r.calls.trim()).toBe(
			"install -d -m 0755 -o root -g root /var/lib/neonotesnas",
		);
		expect(r.stdout).toContain("finished");
	});

	test("no mount table at all counts as not mounted", () => {
		const r = run(null);
		expect(r.calls.trim()).toBe(
			"install -d -m 0755 -o root -g root /var/lib/neonotesnas",
		);
	});

	test("an install that fails on a bare folder warns and does not end the upgrade", () => {
		const r = run(OTHER, true);
		expect(r.status).toBe(0);
		expect(r.stdout).toContain("finished");
		expect(r.stderr).toContain("could not be created or repaired");
	});

	test("mounted plus a failing install (the NUC case): install never runs, so nothing fails", () => {
		const r = run(HOST, true);
		expect(r.calls).toBe("");
		expect(r.status).toBe(0);
		expect(r.stderr).not.toContain("Operation not permitted");
	});
});

// Memory's mount point follows the same rule: the helper's bind of `<share>/<box>/memory` is mounted ON it.
describe("ensure_memory_mount_point", () => {
	const ensure = (mountinfo: string) => {
		writeFileSync(table, `${mountinfo}\n`);
		return spawnSync(
			"bash",
			[
				"-c",
				`set -e; . '${lib}'; install() { echo "install $*"; }; export NEO_MOUNTINFO='${table}'; ensure_memory_mount_point; echo finished`,
			],
			{ encoding: "utf8" },
		).stdout;
	};

	test("made root-owned while nothing is mounted there, left alone while the share's folder is", () => {
		expect(ensure(OTHER)).toContain(
			"install -d -m 0755 -o root -g root /var/lib/neomemorynas\nfinished",
		);
		const mounted = ensure(
			`120 29 0:60 / /var/lib/neomemorynas rw - nfs ${NFS}`,
		);
		expect(mounted).not.toContain("install -d");
		expect(mounted).toContain("left as it is");
		expect(mounted).toContain("finished");
	});

	test("the Notes mount does not count for it", () => {
		expect(ensure(HOST)).toContain("install -d");
	});

	test("stage 20 makes it, neo.service may write what is mounted there, and uninstall takes the bind down", () => {
		const read = (...parts: string[]) =>
			readFileSync(
				join(import.meta.dirname, "..", "..", "install", ...parts),
				"utf8",
			);
		expect(read("stages", "20-user-dirs.sh")).toContain(
			"\nensure_memory_mount_point\n",
		);
		expect(read("units", "neo.service")).toMatch(
			/^ReadWritePaths=.* -\/var\/lib\/neomemorynas /m,
		);
		expect(read("uninstall.sh")).toContain(
			"systemctl disable --now var-lib-neomemorynas.mount",
		);
	});
});
