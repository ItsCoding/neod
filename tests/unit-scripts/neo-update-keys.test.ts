import { spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { makeReleaseTestKey } from "../support/release-test-key.js";
import {
	base,
	calls,
	dirOfScripts,
	env,
	NEW,
	OLD,
	p,
	RUN,
	releases,
	setup,
	status,
	teardown,
} from "./neo-update-harness.js";

// install/update/keys.sh (the key folder: id, check against the pinned list, sync), stage 78 (installs the scripts, the keys and
// the recovery unit; fails on a key that is not on the list), install/update/cli.sh and the `update` branch of install/bin/neo.
// The keys of the shipped folder are the owner's public keys; every other key here is generated for the test.

const REPO = join(dirOfScripts, "..", "..");
const SHIPPED = join(dirOfScripts, "keys");
const LIST = join(REPO, "install", "release", "trusted-keys.txt");
const STAGE = join(REPO, "install", "stages", "78-update.sh");
const generated = makeReleaseTestKey("node");
const other = makeReleaseTestKey("node");

beforeEach(setup);
afterEach(teardown);

const bash = (script: string, extra: Record<string, string> = {}) =>
	spawnSync("bash", ["-c", script], { encoding: "utf8", env: env(extra) });
const lib = `. '${join(dirOfScripts, "keys.sh")}'`;

/** A copy of a keys folder at `name`, to change. */
function keysCopy(name: string) {
	cpSync(SHIPPED, p(name), { recursive: true });
	return p(name);
}

describe("test-only overrides (install/update/lib.sh and keys.sh)", () => {
	const show = (file: string, extra: Record<string, string> = {}) =>
		bash(
			`. '${join(dirOfScripts, file)}'; printf '%s|%s|%s' "\${NEO_UPDATE_ROOT:-}" "\${NEO_UPDATE_ROOT_UID:-}" "\${NEO_UPDATE_HOST_KEYS:-}"`,
			{ NEO_UPDATE_HOST_KEYS: "/elsewhere/keys", ...extra },
		).stdout;

	test("are honoured while the marker file is there", () => {
		for (const file of ["lib.sh", "keys.sh"])
			expect(show(file)).toBe(
				`${p("root")}|${process.getuid?.() ?? 0}|/elsewhere/keys`,
			);
	});

	test.each([
		["no marker variable", ""],
		["a marker that does not exist", "/nonexistent"],
		["a marker with other content", "OTHER"],
	])("are dropped with %s", (_, marker) => {
		if (marker === "OTHER")
			writeFileSync(p("other-marker"), "something else\n");
		const extra = {
			NEO_UPDATE_TEST_MARKER: marker === "OTHER" ? p("other-marker") : marker,
		};
		// lib.sh falls back to the production path; keys.sh reads only the root uid and the host key folder, and drops those
		expect(show("lib.sh", extra)).toBe("/var/lib/neo-update||");
		expect(show("keys.sh", extra)).toBe(`${p("root")}||`);
	});

	test("keys.sh does not unset what stage 78 set before it sourced it (the installer runs with set -u)", () => {
		const r = bash(
			`set -u; NEO_UPDATE_ROOT_DIR=/var/lib/neo-update; NEO_UPDATE_LIB_DIR=/usr/local/lib/neo/update; . '${join(dirOfScripts, "keys.sh")}'; printf '%s %s' "$NEO_UPDATE_ROOT_DIR" "$NEO_UPDATE_LIB_DIR"`,
			{ NEO_UPDATE_TEST_MARKER: "/nonexistent" },
		);
		expect(r.stderr).toBe("");
		expect(r.stdout).toBe("/var/lib/neo-update /usr/local/lib/neo/update");
	});
});

describe("update_key_id", () => {
	test("gives the id minisign shows, for the owner's shipped keys and for a generated key", () => {
		expect(
			bash(`${lib}; update_key_id '${join(SHIPPED, "release-1.pub")}'`).stdout,
		).toBe("1EA499032C73CC22");
		expect(
			bash(
				`${lib}; update_key_id '${join(SHIPPED, "nightly", "nightly-1.pub")}'`,
			).stdout,
		).toBe("E683D8227164ED83");
		writeFileSync(p("g.pub"), generated.pubText);
		expect(bash(`${lib}; update_key_id '${p("g.pub")}'`).stdout).toBe(
			generated.keyId,
		);
	});

	test("refuses what is not an SLH-DSA key file", () => {
		const ed =
			"untrusted comment: key\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3\n";
		const cases: [string, string][] = [
			["an Ed25519 key", ed],
			["one line", "untrusted comment: x\n"],
			["three lines", `${generated.pubText}extra\n`],
			["not base64", "untrusted comment: x\n!!!!\n"],
			["too short", `untrusted comment: x\n${"A".repeat(52)}\n`],
			["empty", ""],
			["too large", `${generated.pubText}${"x".repeat(2000)}`],
		];
		for (const [label, text] of cases) {
			writeFileSync(p("bad.pub"), text);
			const r = bash(`${lib}; update_key_id '${p("bad.pub")}'`);
			expect(r.status, label).not.toBe(0);
			expect(r.stdout, label).toBe("");
		}
		writeFileSync(p("real.pub"), generated.pubText);
		symlinkSync(p("real.pub"), p("link.pub"));
		expect(bash(`${lib}; update_key_id '${p("link.pub")}'`).status).not.toBe(0);
	});
});

describe("update_check_shipped_keys", () => {
	const check = (dir: string) =>
		bash(`${lib}; update_check_shipped_keys '${dir}' '${LIST}'`);

	test("the folder this release ships is exactly its list", () => {
		const r = check(SHIPPED);
		expect(r.status, r.stderr).toBe(0);
	});

	test("a generated key in the folder is refused, and a test key can never ship", () => {
		const dir = keysCopy("with-test-key");
		writeFileSync(join(dir, "test-1.pub"), generated.pubText);
		expect(check(dir).status).not.toBe(0);
		writeFileSync(join(dir, "nightly", "test-2.pub"), other.pubText);
		expect(check(dir).status).not.toBe(0);
	});

	test("a pinned key that is missing is refused", () => {
		const dir = keysCopy("missing");
		rmSync(join(dir, "release-1.pub"));
		expect(check(dir).status).not.toBe(0);
		const second = keysCopy("missing-nightly");
		rmSync(join(second, "nightly", "nightly-1.pub"));
		expect(check(second).status).not.toBe(0);
	});

	test("a key in the wrong folder is refused (the nightly key in the top folder would be good for every channel)", () => {
		const dir = keysCopy("wrong-folder");
		cpSync(
			join(dir, "nightly", "nightly-1.pub"),
			join(dir, "nightly-in-top.pub"),
		);
		rmSync(join(dir, "nightly", "nightly-1.pub"));
		expect(check(dir).status).not.toBe(0);
	});

	test("a stray file, a hidden file, a link, a deeper folder and a renamed key are refused", () => {
		const stray = keysCopy("stray");
		writeFileSync(join(stray, "notes.txt"), "x");
		expect(check(stray).status).not.toBe(0);
		const hidden = keysCopy("hidden");
		writeFileSync(join(hidden, ".extra"), "x");
		expect(check(hidden).status).not.toBe(0);
		const link = keysCopy("link");
		symlinkSync(join(link, "release-1.pub"), join(link, "alias.pub"));
		expect(check(link).status).not.toBe(0);
		const deep = keysCopy("deep");
		mkdirSync(join(deep, "nightly", "more"));
		expect(check(deep).status).not.toBe(0);
		const renamed = keysCopy("renamed");
		cpSync(join(renamed, "release-1.pub"), join(renamed, "release-2.pub"));
		rmSync(join(renamed, "release-1.pub"));
		expect(check(renamed).status).not.toBe(0);
	});

	test("a missing list or folder is refused", () => {
		expect(
			bash(`${lib}; update_check_shipped_keys '${SHIPPED}' '${p("nope.txt")}'`)
				.status,
		).not.toBe(0);
		expect(check(p("nope")).status).not.toBe(0);
	});
});

describe("update_sync_keys", () => {
	const sync = (src: string, dst: string) =>
		bash(
			`${lib}; update_sync_keys '${src}' '${dst}'; rc=$?; echo "changed=$UPDATE_KEYS_CHANGED"; exit $rc`,
		);
	const names = (dir: string) =>
		readdirSync(dir)
			.sort()
			.map((n) => (statSync(join(dir, n)).isDirectory() ? `${n}/` : n));

	test("makes the host's folder equal to the release's: adds, replaces and removes", () => {
		const host = p("host-keys");
		mkdirSync(join(host, "nightly"), { recursive: true });
		writeFileSync(join(host, "release-1.pub"), "an old, different key file");
		writeFileSync(join(host, "retired-1.pub"), "a key the release dropped");
		writeFileSync(join(host, "nightly", "old-nightly.pub"), "dropped");
		writeFileSync(join(host, "stray.txt"), "x");
		const r = sync(SHIPPED, host);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout).toContain("changed=1");
		expect(names(host)).toEqual(["nightly/", "release-1.pub"]);
		expect(names(join(host, "nightly"))).toEqual(["nightly-1.pub"]);
		expect(readFileSync(join(host, "release-1.pub"), "utf8")).toBe(
			readFileSync(join(SHIPPED, "release-1.pub"), "utf8"),
		);
		expect(statSync(join(host, "release-1.pub")).mode & 0o777).toBe(0o644);
		expect(statSync(host).mode & 0o777).toBe(0o755);
		expect(statSync(join(host, "nightly")).mode & 0o777).toBe(0o755);
		expect(existsSync(`${host}.new`)).toBe(false);
		expect(existsSync(`${host}.old`)).toBe(false);
	});

	test("a folder that is already equal is left alone", () => {
		const host = p("host-keys");
		expect(sync(SHIPPED, host).stdout).toContain("changed=1");
		const again = sync(SHIPPED, host);
		expect(again.status).toBe(0);
		expect(again.stdout).toContain("changed=0");
	});

	test("a key added by a release arrives, and a rotated one replaces the old", () => {
		const release = keysCopy("release-2");
		writeFileSync(join(release, "release-2.pub"), generated.pubText);
		const host = p("host-keys");
		sync(SHIPPED, host);
		sync(release, host);
		expect(names(host)).toEqual(["nightly/", "release-1.pub", "release-2.pub"]);
		rmSync(join(release, "release-1.pub"));
		sync(release, host);
		expect(names(host)).toEqual(["nightly/", "release-2.pub"]);
	});

	test("a link in place of the folder, or of its nightly folder, is refused", () => {
		mkdirSync(p("elsewhere"));
		symlinkSync(p("elsewhere"), p("link-keys"));
		expect(sync(SHIPPED, p("link-keys")).status).not.toBe(0);
		expect(readdirSync(p("elsewhere"))).toEqual([]);
		const host = p("host-keys");
		mkdirSync(host);
		symlinkSync(p("elsewhere"), join(host, "nightly"));
		expect(sync(SHIPPED, host).status).not.toBe(0);
		expect(readdirSync(p("elsewhere"))).toEqual([]);
	});
});

describe("stage 78", () => {
	function release(root = p("release")) {
		mkdirSync(join(root, "update"), { recursive: true });
		mkdirSync(join(root, "units"), { recursive: true });
		for (const f of readdirSync(dirOfScripts))
			if (f.endsWith(".sh"))
				cpSync(join(dirOfScripts, f), join(root, "update", f));
		cpSync(SHIPPED, join(root, "update", "keys"), { recursive: true });
		cpSync(LIST, join(root, "update", "trusted-keys.txt"));
		cpSync(
			join(REPO, "install", "units", "neo-update-recover.service"),
			join(root, "units", "neo-update-recover.service"),
		);
		// the hardware check is installed by this stage too (its script and its unit)
		mkdirSync(join(root, "hwcheck"), { recursive: true });
		cpSync(
			join(REPO, "install", "hwcheck", "run.sh"),
			join(root, "hwcheck", "run.sh"),
		);
		cpSync(
			join(REPO, "install", "units", "neo-hwcheck.service"),
			join(root, "units", "neo-hwcheck.service"),
		);
		cpSync(
			join(REPO, "install", "units", "neo-hwcheck-boot.service"),
			join(root, "units", "neo-hwcheck-boot.service"),
		);
		return root;
	}
	function fakeStat() {
		writeFileSync(
			p("bin/stat"),
			`#!/bin/bash\nif [ "$1" = -c ] && [ "$2" = '%a %U:%G' ]; then echo '755 root:root'; exit 0; fi\nexec /usr/bin/stat "$@"\n`,
			{ mode: 0o755 },
		);
	}
	const lines = {
		root: () => p("var/neo-update"),
		lib: () => p("usr/neo/update"),
		units: () => p("etc/systemd"),
	};
	function stage(root = p("release")) {
		mkdirSync(lines.units(), { recursive: true });
		mkdirSync(lines.root(), { recursive: true });
		chmodSync(lines.root(), 0o755);
		fakeStat();
		return bash(
			`set -eu; HERE='${root}'; NEO_SYSTEMD_DIR='${lines.units()}'; log() { echo "log: $*"; }; die() { echo "die: $*" >&2; exit 1; }; . '${STAGE}'`,
			{
				NEO_UPDATE_ROOT_DIR: lines.root(),
				NEO_UPDATE_LIB_DIR: lines.lib(),
				NEO_HWCHECK_DIR: p("var/hwcheck"),
				NEO_HWCHECK_SHARE: p("usr/hwcheck"),
			},
		);
	}

	test("installs the hardware check: its script (0755), its unit and its folder, once", () => {
		release();
		const r = stage();
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(statSync(join(p("usr/hwcheck"), "run.sh")).mode & 0o777).toBe(0o755);
		expect(readFileSync(join(p("usr/hwcheck"), "run.sh"), "utf8")).toBe(
			readFileSync(join(REPO, "install", "hwcheck", "run.sh"), "utf8"),
		);
		expect(statSync(p("var/hwcheck")).isDirectory()).toBe(true);
		expect(existsSync(join(lines.units(), "neo-hwcheck.service"))).toBe(true);
		expect(r.stdout).toContain("installed the hardware check");
		expect(existsSync(join(lines.units(), "neo-hwcheck-boot.service"))).toBe(
			true,
		);
		// the check's unit is never enabled or started here: the helper starts it. The boot cleanup is enabled (it runs at the next
		// boot), never started: nothing is restarted on a worker during its update.
		expect(calls().filter((c) => /neo-hwcheck/.test(c))).toEqual([
			"systemctl is-enabled -- neo-hwcheck-boot.service",
			"systemctl enable --quiet neo-hwcheck-boot.service",
		]);
		// a second run changes nothing
		writeFileSync(p("calls"), "");
		const again = stage();
		expect(again.stdout).toContain("hardware check: no change");
		expect(calls().filter((c) => c.includes("stop"))).toEqual([]);
		// a changed script is installed again
		writeFileSync(
			join(p("release"), "hwcheck", "run.sh"),
			"#!/bin/bash\n# newer\n",
		);
		expect(stage().stdout).toContain("installed the hardware check");
		expect(readFileSync(join(p("usr/hwcheck"), "run.sh"), "utf8")).toContain(
			"newer",
		);
	});

	test("the folders of the hardware check are the real ones without the test marker", () => {
		const text = readFileSync(STAGE, "utf8");
		expect(text).toMatch(/unset [^\n]*NEO_HWCHECK_DIR NEO_HWCHECK_SHARE/);
		expect(text).toContain(
			'NEO_HWCHECK_DIR="${NEO_HWCHECK_DIR:-/var/lib/neo-hwcheck}"',
		);
	});

	test("installs the six scripts, the keys, kept/ and the recovery unit, enables the unit and restarts the helper", () => {
		release();
		const r = stage();
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(readdirSync(lines.lib()).sort()).toEqual([
			"cli.sh",
			"keys",
			"keys.sh",
			"lib.sh",
			"recover.sh",
			"rollback.sh",
			"run.sh",
		]);
		expect(statSync(join(lines.lib(), "recover.sh")).mode & 0o777).toBe(0o755);
		expect(readdirSync(join(lines.lib(), "keys")).sort()).toEqual([
			"nightly",
			"release-1.pub",
		]);
		expect(statSync(join(lines.root(), "kept")).isDirectory()).toBe(true);
		expect(existsSync(join(lines.units(), "neo-update-recover.service"))).toBe(
			true,
		);
		const seen = calls();
		expect(seen).toContain("systemctl daemon-reload");
		expect(seen).toContain(
			"systemctl enable --quiet neo-update-recover.service",
		);
		expect(seen).toContain("systemctl stop neo-helper.service");
		// the unit is enabled, never started (it runs at boot)
		expect(seen.filter((c) => c.includes("start"))).toEqual([]);
		expect(r.stdout).toContain("1EA499032C73CC22");
		expect(r.stdout).toContain("E683D8227164ED83");
	});

	test("makes no folder and no file for host keys or a policy, and reads none", () => {
		release();
		stage();
		const everything = (dir: string): string[] =>
			readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
				e.isDirectory()
					? [
							e.name,
							...everything(join(dir, e.name)).map((n) => `${e.name}/${n}`),
						]
					: [e.name],
			);
		const all = [
			...everything(lines.root()),
			...everything(lines.lib()),
			...everything(lines.units()),
		].join(" ");
		expect(all).not.toMatch(/update-keys\.d|policy|allow-unsigned/);
		const text = readFileSync(STAGE, "utf8");
		expect(text).not.toMatch(/update-keys\.d.*(install|mkdir|cp |>)/);
		expect(text).not.toMatch(/update-policy|allow-unsigned/);
	});

	test("a second run changes nothing and leaves the helper running", () => {
		release();
		stage();
		writeFileSync(p("calls"), "");
		const r = stage();
		expect(r.status, r.stderr + r.stdout).toBe(0);
		expect(r.stdout).toContain("no change");
		expect(calls().filter((c) => c.includes("stop"))).toEqual([]);
	});

	test("keys are added, replaced and removed on the host when a release changes them", () => {
		release();
		stage();
		const rel = p("release/update/keys");
		writeFileSync(join(rel, "release-2.pub"), generated.pubText);
		// the list must say so too, or the stage refuses
		const list = join(p("release"), "update", "trusted-keys.txt");
		writeFileSync(
			list,
			`${readFileSync(list, "utf8")}${generated.keyId} release-2.pub any\n`,
		);
		writeFileSync(p("calls"), "");
		expect(stage().status).toBe(0);
		expect(readdirSync(join(lines.lib(), "keys")).sort()).toEqual([
			"nightly",
			"release-1.pub",
			"release-2.pub",
		]);
		expect(calls()).toContain("systemctl stop neo-helper.service");
		// dropped by the next release
		rmSync(join(rel, "release-1.pub"));
		writeFileSync(
			list,
			`${readFileSync(list, "utf8")
				.split("\n")
				.filter((l) => !l.includes("release-1.pub"))
				.join("\n")}`,
		);
		expect(stage().status).toBe(0);
		expect(readdirSync(join(lines.lib(), "keys")).sort()).toEqual([
			"nightly",
			"release-2.pub",
		]);
	});

	test("a key that is not on the list stops the stage before anything is installed on the host", () => {
		const root = release();
		const keys = join(root, "update", "keys");
		const hostBefore = () =>
			existsSync(lines.lib()) ? readdirSync(lines.lib()) : [];
		for (const mutate of [
			// a generated test key
			() => writeFileSync(join(keys, "test-1.pub"), generated.pubText),
			// a pinned key missing
			() => rmSync(join(keys, "release-1.pub")),
			// the nightly key in the wrong folder
			() => {
				cpSync(
					join(keys, "nightly", "nightly-1.pub"),
					join(keys, "nightly-1.pub"),
				);
				rmSync(join(keys, "nightly", "nightly-1.pub"));
			},
		]) {
			rmSync(root, { recursive: true, force: true });
			rmSync(lines.lib(), { recursive: true, force: true });
			release();
			mutate();
			const r = stage();
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("trusted keys");
			// no host keys folder, and the keys of the host were not touched
			expect(existsSync(join(lines.lib(), "keys"))).toBe(false);
			expect(hostBefore().includes("keys")).toBe(false);
			expect(existsSync(p("etc/neo/update-keys.d"))).toBe(false);
			expect(existsSync(p("etc/neo/update-policy.json"))).toBe(false);
		}
	});

	test("a symbolic link where the host's keys belong is refused", () => {
		release();
		mkdirSync(p("elsewhere"));
		mkdirSync(lines.lib(), { recursive: true });
		symlinkSync(p("elsewhere"), join(lines.lib(), "keys"));
		const r = stage();
		expect(r.status).not.toBe(0);
		expect(readdirSync(p("elsewhere"))).toEqual([]);
	});

	test("a kept/ that is a link is refused", () => {
		release();
		mkdirSync(lines.root(), { recursive: true });
		mkdirSync(p("elsewhere"));
		symlinkSync(p("elsewhere"), join(lines.root(), "kept"));
		expect(stage().status).not.toBe(0);
	});
});

describe("neo update (install/update/cli.sh and install/bin/neo)", () => {
	const asRoot = () => writeFileSync(p("as-root"), "");
	const cli = (args: string[], extra: Record<string, string> = {}) =>
		spawnSync("bash", [join(dirOfScripts, "cli.sh"), ...args], {
			encoding: "utf8",
			env: env({
				NEO_UPDATE_KEYS: SHIPPED,
				NEO_UPDATE_HOST_KEYS: p("host-keys"),
				...extra,
			}),
		});

	test("keys lists the installed keys with id, name, scope and where, read only", () => {
		asRoot();
		mkdirSync(p("host-keys"));
		writeFileSync(join(p("host-keys"), "dev-1.pub"), generated.pubText);
		const r = cli(["keys"]);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout.trim().split("\n")).toEqual([
			"1EA499032C73CC22 release-1 any release",
			"E683D8227164ED83 nightly-1 nightly release",
			`${generated.keyId} dev-1 any host`,
		]);
		expect(calls()).toEqual([]);
	});

	test("rollback starts rollback.sh in the neo-update unit, as the helper does", () => {
		asRoot();
		releases(NEW);
		const r = cli(["rollback", OLD]);
		expect(r.status, r.stderr + r.stdout).toBe(0);
		const run = calls().find((c) => c.startsWith("systemd-run"));
		expect(run).toContain("--unit=neo-update");
		expect(run).toContain("--no-block");
		expect(run).toContain(`-- ${join(dirOfScripts, "rollback.sh")}`);
		expect(run).toMatch(/ [0-9a-f]{16} /);
		expect(run).toContain(` ${OLD} no-db`);
		expect(status()).toMatchObject({
			kind: "rollback",
			state: "starting",
			version: OLD,
			restoreDatabase: false,
		});
		expect(RUN).toHaveLength(16);
	});

	test("rollback --with-db needs the database copy", () => {
		asRoot();
		releases(NEW);
		expect(cli(["rollback", OLD, "--with-db"]).status).toBe(3);
		writeFileSync(p(`state/backups/pre-update-${OLD}.db`), "copy");
		const r = cli(["rollback", OLD, "--with-db"]);
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout + r.stderr).toContain(
			"signs everybody out, ends API tokens and switches guests off",
		);
		expect(r.stdout).toContain("approved again here, on the server");
		expect(calls().find((c) => c.startsWith("systemd-run"))).toContain(
			` ${OLD} with-db`,
		);
		expect(status().restoreDatabase).toBe(true);
	});

	test("rollback refuses the running release, an unknown one, a path, a running unit and bad arguments", () => {
		asRoot();
		releases(NEW);
		for (const args of [
			["rollback", NEW],
			["rollback", "0.0.0-nope"],
			["rollback", "../x"],
			["rollback", ""],
			["rollback"],
			["rollback", OLD, NEW],
			["rollback", OLD, "--force"],
			["unknown"],
			[],
			["keys", "extra"],
		])
			expect(cli(args).status, args.join(" ")).not.toBe(0);
		writeFileSync(p("neo-active"), "");
		// the unit check uses the same fake `systemctl is-active` for neo-update.service
		expect(calls().filter((c) => c.startsWith("systemd-run"))).toEqual([]);
	});

	test.skipIf(process.getuid?.() === 0)(
		"as another user it is refused before anything is read or started",
		() => {
			releases(NEW);
			for (const args of [["keys"], ["rollback", OLD]]) {
				const r = cli(args);
				expect(r.status).not.toBe(0);
				expect(r.stderr).toMatch(/sudo/);
				expect(r.stdout).toBe("");
			}
			expect(calls()).toEqual([]);
			expect(existsSync(p("root/status.json"))).toBe(false);
		},
	);

	test.skipIf(process.getuid?.() === 0)(
		"`neo update ...` as a user that is not root says to use sudo and runs nothing",
		() => {
			const r = spawnSync(
				"bash",
				[join(REPO, "install", "bin", "neo"), "update", "keys"],
				{ encoding: "utf8", env: env() },
			);
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("Run this with sudo");
			expect(calls()).toEqual([]);
		},
	);

	test("there is no command that allows an unsigned build or adds a key", () => {
		const cliText = readFileSync(join(dirOfScripts, "cli.sh"), "utf8");
		const neoText = readFileSync(join(REPO, "install", "bin", "neo"), "utf8");
		for (const text of [cliText, neoText])
			expect(text).not.toMatch(
				/allow-unsigned|update-policy|trust-key|add-key/i,
			);
		asRoot();
		for (const args of [
			["allow-unsigned"],
			["trust", "x.pub"],
			["add-key", "x"],
		])
			expect(cli(args).status).toBe(2);
	});

	test("the tests' base folder is a real temporary folder", () => {
		expect(base()).toMatch(/neo-update-scripts-/);
	});
});
