import { spawnSync } from "node:child_process";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash.js";

// install/tools/state-lock/manifest.sh on real temporary trees (no device, no stand-in): what the manifest records, and that a
// changed, removed or added file, or a changed link, makes the verification fail and names the path (MUST-PROVE item 92).

const MANIFEST = fileURLToPath(
	new URL("../../install/tools/state-lock/manifest.sh", import.meta.url),
);

let base: string;
beforeAll(() => {
	base = mkdtempSync(join(tmpdir(), "neo-manifest-"));
});
afterAll(() => {
	rmSync(base, { recursive: true, force: true });
});

function put(root: string, path: string, content: string) {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), content);
}

/** A tree with two targets (a folder and a file) and a bind list that names them. */
function tree() {
	const root = mkdtempSync(join(base, "t-"));
	put(root, "tree/var/lib/neo/neo.db", "database\n");
	put(root, "tree/var/lib/neo/sub/a b.txt", "with a space\n");
	put(root, "tree/var/lib/neo/sub/empty", "");
	symlinkSync("neo.db", join(root, "tree/var/lib/neo/link"));
	put(root, "tree/etc/neo/neo.env", "NEO_FEATURES=home\n");
	put(root, "tree/var/log/syslog", "changing\n");
	writeFileSync(
		join(root, "binds.list"),
		"dir /var/lib/neo\nfile /etc/neo/neo.env\ndir /var/log\n",
	);
	return { root, base: join(root, "tree"), list: join(root, "binds.list") };
}

function run(args: string[], extra: Record<string, string> = {}) {
	return spawnSync(TEST_BASH, [MANIFEST, ...args], {
		encoding: "utf8",
		env: { PATH: process.env.PATH ?? "", NEO_CONV_TESTING: "1", ...extra },
	});
}

const volatile = ["--volatile", "/var/log"];

describe("manifest.sh build", () => {
	test("a link below a volatile folder is not recorded either (Debian's /var/log/README is one), a link elsewhere is", () => {
		const t = tree();
		symlinkSync(
			"../../usr/share/doc/README.logs",
			join(t.base, "var/log/README"),
		);
		const r = run(["build", "--base", t.base, "--list", t.list, ...volatile]);
		expect(r.status, r.stderr).toBe(0);
		const lines = r.stdout.trim().split("\n");
		expect(lines.some((l) => l.includes("/var/log/README"))).toBe(false);
		expect(lines).toContain("L\tneo.db\t/var/lib/neo/link");
	});

	test("records files, sizes, sha256, links and counts per target; volatile paths only by name", () => {
		const t = tree();
		const r = run(["build", "--base", t.base, "--list", t.list, ...volatile]);
		expect(r.status).toBe(0);
		const lines = r.stdout.trim().split("\n");
		expect(lines[0]).toBe("#neo-manifest v2");
		expect(lines).toContain("D\t/var/lib/neo\t3\t22");
		expect(lines).toContain("D\t/etc/neo/neo.env\t1\t18");
		expect(lines).toContain("V\t/var/log");
		expect(lines.some((l) => l.endsWith("\t/var/lib/neo/sub/a b.txt"))).toBe(
			true,
		);
		const db = lines.find((l) => l.endsWith("\t/var/lib/neo/neo.db"));
		expect(db).toMatch(/^F\t9\t[0-9a-f]{64}\t\/var\/lib\/neo\/neo\.db$/);
		expect(lines).toContain("L\tneo.db\t/var/lib/neo/link");
		// the volatile log is not hashed
		expect(lines.some((l) => l.includes("syslog"))).toBe(false);
		// every entry has its type, mode, owner, links and device number (a folder has no link count, a link no mode)
		expect(lines.filter((l) => l.startsWith("T\t")).length).toBeGreaterThan(5);
		expect(
			lines.some((l) =>
				/^T\tf\t[0-7]+\t\d+\t\d+\t1\t-\t\/var\/lib\/neo\/neo\.db$/.test(l),
			),
		).toBe(true);
		expect(
			lines.some((l) =>
				/^T\td\t[0-7]+\t\d+\t\d+\t-\t-\t\/var\/lib\/neo\/sub$/.test(l),
			),
		).toBe(true);
		expect(
			lines.some((l) =>
				/^T\tl\t-\t\d+\t\d+\t-\t-\t\/var\/lib\/neo\/link$/.test(l),
			),
		).toBe(true);
		expect(lines.some((l) => l.startsWith("T\t") && l.includes("syslog"))).toBe(
			false,
		);
	});

	test("the same tree built twice is byte-identical", () => {
		const t = tree();
		const a = run(["build", "--base", t.base, "--list", t.list, ...volatile]);
		const b = run(["build", "--base", t.base, "--list", t.list, ...volatile]);
		expect(a.stdout).toBe(b.stdout);
	});

	test("a file name with a tab or a newline stops the build and names it", () => {
		const t = tree();
		put(t.base, "var/lib/neo/bad\tname", "x");
		const r = run(["build", "--base", t.base, "--list", t.list, ...volatile]);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain("cannot be recorded");
	});

	test("a missing target is a line of its own", () => {
		const t = tree();
		rmSync(join(t.base, "etc/neo/neo.env"));
		const r = run(["build", "--base", t.base, "--list", t.list, ...volatile]);
		expect(r.stdout).toContain("M\t/etc/neo/neo.env");
	});
});

describe("manifest.sh records more than the content (review 9, m1)", () => {
	const manifest = (
		t: ReturnType<typeof tree>,
		env: Record<string, string> = {},
	) => run(["build", "--base", t.base, "--list", t.list, ...volatile], env);

	test.each([
		[
			"a changed mode",
			(t: ReturnType<typeof tree>) =>
				chmodSync(join(t.base, "var/lib/neo/neo.db"), 0o600),
		],
		[
			"a hard link that is gone or new",
			(t: ReturnType<typeof tree>) =>
				linkSync(
					join(t.base, "var/lib/neo/neo.db"),
					join(t.base, "var/lib/neo/neo.db.link"),
				),
		],
		[
			"an empty folder that is gone or new",
			(t: ReturnType<typeof tree>) =>
				mkdirSync(join(t.base, "var/lib/neo/emptydir")),
		],
		[
			"a changed mode of a folder",
			(t: ReturnType<typeof tree>) =>
				chmodSync(join(t.base, "var/lib/neo/sub"), 0o700),
		],
	])("%s changes the manifest", (_name, change) => {
		const t = tree();
		const before = manifest(t).stdout;
		change(t);
		expect(manifest(t).stdout).not.toBe(before);
	});

	test("extended attributes (ACLs, capabilities, overlay opaque marks) are recorded, and a changed one is a difference", () => {
		const t = tree();
		const bin = mkdtempSync(join(base, "bin-"));
		writeFileSync(
			join(bin, "getfattr"),
			'#!/bin/bash\necho "$*" >>"$FAKE_LOG"\nseen=0\nfor a in "$@"; do\n  if [ "$seen" = 1 ]; then case "$a" in */var/lib/neo | */var/lib/neo/sub) printf "# file: %s\\ntrusted.overlay.opaque=0x%s\\n\\n" "$a" "${FAKE_XATTR:-79}" ;; esac; fi\n  [ "$a" = -- ] && seen=1\ndone\n',
		);
		chmodSync(join(bin, "getfattr"), 0o755);
		const path = `${bin}:${process.env.PATH ?? ""}`;
		const log = join(bin, "getfattr.log");
		const a = manifest(t, { PATH: path, FAKE_LOG: log });
		expect(a.status, a.stderr).toBe(0);
		expect(a.stdout).toContain(`X\t/var/lib/neo\ttrusted.overlay.opaque=0x79`);
		expect(a.stdout).toContain(
			`X\t/var/lib/neo/sub\ttrusted.overlay.opaque=0x79`,
		);
		const b = manifest(t, { PATH: path, FAKE_LOG: log, FAKE_XATTR: "78" });
		expect(b.stdout).not.toBe(a.stdout);
	});

	test("the ACL a network share shows for the folder it is mounted on is left out: the copy cannot have it", () => {
		const t = tree();
		const bin = mkdtempSync(join(base, "bin-"));
		writeFileSync(
			join(bin, "getfattr"),
			'#!/bin/bash\nseen=0\nfor a in "$@"; do\n  if [ "$seen" = 1 ]; then case "$a" in */var/lib/neo) printf "# file: %s\\nsystem.nfs4_acl=0x00\\n\\n" "$a" ;; */var/lib/neo/sub) printf "# file: %s\\nsystem.cifs_acl=0x01\\nsystem.posix_acl_access=0x02\\nuser.a=0x03\\n\\n" "$a" ;; esac; fi\n  [ "$a" = -- ] && seen=1\ndone\n',
		);
		chmodSync(join(bin, "getfattr"), 0o755);
		const r = manifest(t, { PATH: `${bin}:${process.env.PATH ?? ""}` });
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout.split("\n").filter((l) => l.startsWith("X\t"))).toEqual([
			"X\t/var/lib/neo/sub\tsystem.posix_acl_access=0x02;user.a=0x03",
		]);
	});

	test("getfattr is asked only about the paths the find -xdev walk named: never -R, never a volatile path (review 10, m-A)", () => {
		const t = tree();
		const bin = mkdtempSync(join(base, "bin-"));
		writeFileSync(
			join(bin, "getfattr"),
			'#!/bin/bash\necho "$*" >>"$FAKE_LOG"\n',
		);
		chmodSync(join(bin, "getfattr"), 0o755);
		const log = join(bin, "getfattr.log");
		const r = manifest(t, {
			PATH: `${bin}:${process.env.PATH ?? ""}`,
			FAKE_LOG: log,
		});
		expect(r.status, r.stderr).toBe(0);
		const calls = readFileSync(log, "utf8");
		expect(calls).not.toMatch(/(^| )-R( |$)/);
		expect(calls).toContain(`${t.base}/var/lib/neo/neo.db`);
		expect(calls).toContain(`${t.base}/etc/neo/neo.env`);
		// /var/log is volatile: nothing below it is asked
		expect(calls).not.toContain("/var/log");
	});

	// a host that has getfattr (Debian with attr installed: item 135, the run under its bash 5.2) cannot show the refusal: the tool is on every PATH
	const hasGetfattr =
		spawnSync("sh", ["-c", "command -v getfattr"]).status === 0;
	test.skipIf(hasGetfattr)(
		"without getfattr a real run is refused (the tests alone skip it)",
		() => {
			const t = tree();
			const r = run(
				["build", "--base", t.base, "--list", t.list, ...volatile],
				{
					NEO_CONV_TESTING: "",
				},
			);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("getfattr is missing");
		},
	);
});

describe("manifest.sh verify", () => {
	function manifestOf(t: ReturnType<typeof tree>) {
		const out = join(t.root, "manifest.tsv");
		const r = run(["build", "--base", t.base, "--list", t.list, ...volatile]);
		writeFileSync(out, r.stdout);
		return out;
	}
	const verify = (t: ReturnType<typeof tree>, m: string) =>
		run([
			"verify",
			"--base",
			t.base,
			"--list",
			t.list,
			"--manifest",
			m,
			...volatile,
		]);

	test("a hard link whose partner is outside the targets: only its count differs, and verify reports it but passes (review 10, m-G)", () => {
		const t = tree();
		put(t.root, "tree/elsewhere/partner", "shared\n");
		linkSync(
			join(t.root, "tree/elsewhere/partner"),
			join(t.root, "tree/var/lib/neo/linked"),
		);
		const m = manifestOf(t);
		// the copy: the file is a separate file of its own (rsync -H joins links only inside one target)
		rmSync(join(t.base, "var/lib/neo/linked"));
		put(t.base, "var/lib/neo/linked", "shared\n");
		const r = verify(t, m);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).toContain("hard-link count");
		expect(r.stderr).toContain("/var/lib/neo/linked");
		// the content differing as well is still a failure
		put(t.base, "var/lib/neo/linked", "changed\n");
		expect(verify(t, m).status).not.toBe(0);
	});

	test("an unchanged tree verifies, and a changed volatile log does not matter", () => {
		const t = tree();
		const m = manifestOf(t);
		put(t.base, "var/log/syslog", "something else entirely\n");
		expect(verify(t, m).status).toBe(0);
	});

	test.each([
		[
			"a flipped byte",
			(t: ReturnType<typeof tree>) =>
				put(t.base, "var/lib/neo/neo.db", "datAbase\n"),
			"neo.db",
		],
		[
			"a removed file",
			(t: ReturnType<typeof tree>) =>
				rmSync(join(t.base, "var/lib/neo/sub/a b.txt")),
			"a b.txt",
		],
		[
			"an added file",
			(t: ReturnType<typeof tree>) => put(t.base, "var/lib/neo/extra", "new"),
			"extra",
		],
		[
			"a changed link",
			(t: ReturnType<typeof tree>) => {
				rmSync(join(t.base, "var/lib/neo/link"));
				symlinkSync("elsewhere", join(t.base, "var/lib/neo/link"));
			},
			"link",
		],
		[
			"a changed single file",
			(t: ReturnType<typeof tree>) =>
				put(t.base, "etc/neo/neo.env", "NEO_FEATURES=none\n"),
			"neo.env",
		],
	])("%s fails and names the path", (_name, change, path) => {
		const t = tree();
		const m = manifestOf(t);
		change(t);
		const r = verify(t, m);
		expect(r.status).not.toBe(0);
		expect(r.stderr).toContain(path);
	});
});

// The system move hashes the whole root: one target `dir /` (install/tools/system-move/root.list) with the folders it leaves out as volatile paths.
describe("manifest.sh with the root as the only target", () => {
	function rootTree() {
		const root = mkdtempSync(join(base, "r-"));
		put(root, "tree/etc/hostname", "neo-host\n");
		put(root, "tree/var/lib/neo/neo.db", "database\n");
		put(root, "tree/var/log/syslog", "changing\n");
		put(root, "tree/mnt/neo-move/root/etc/hostname", "the copy itself\n");
		writeFileSync(join(root, "root.list"), "dir /\n");
		return { base: join(root, "tree"), list: join(root, "root.list") };
	}
	const rootVolatile = ["--volatile", "/var/log /mnt/neo-move"];

	test("hashes every file below / except the volatile folders, and names the volatile folders", () => {
		const t = rootTree();
		const r = run([
			"build",
			"--base",
			`${t.base}/`,
			"--list",
			t.list,
			...rootVolatile,
		]);
		expect(r.status, r.stderr).toBe(0);
		const lines = r.stdout.trim().split("\n");
		expect(lines).toContain("D\t/\t2\t18");
		expect(
			lines.some(
				(l) => l.endsWith("\t/etc/hostname") && l.startsWith("F\t9\t"),
			),
		).toBe(true);
		expect(lines.some((l) => l.endsWith("/syslog") && l.startsWith("F"))).toBe(
			false,
		);
		expect(
			lines.some(
				(l) =>
					l.includes("the copy itself") ||
					l.endsWith("/mnt/neo-move/root/etc/hostname"),
			),
		).toBe(false);
		expect(lines).toContain("V\t/var/log");
		expect(lines).toContain("V\t/mnt/neo-move");
	});

	test("the same tree under another base verifies against it, and a changed file fails", () => {
		const t = rootTree();
		const m = join(t.base, "..", "m.tsv");
		const built = run([
			"build",
			"--base",
			`${t.base}/`,
			"--list",
			t.list,
			...rootVolatile,
		]);
		writeFileSync(m, built.stdout);
		const ok = run([
			"verify",
			"--base",
			t.base,
			"--list",
			t.list,
			"--manifest",
			m,
			...rootVolatile,
		]);
		expect(ok.status, ok.stderr).toBe(0);
		put(t.base, "etc/hostname", "other-host\n");
		const bad = run([
			"verify",
			"--base",
			t.base,
			"--list",
			t.list,
			"--manifest",
			m,
			...rootVolatile,
		]);
		expect(bad.status).not.toBe(0);
		expect(bad.stderr).toContain("hostname");
	});
});
