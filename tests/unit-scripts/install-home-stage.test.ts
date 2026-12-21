import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash.js";

// Stage 73's section for the login user's home folder, and install.sh's call of the tidy. The section runs here with stand-ins for
// getent, setsid and runuser (the scripts of install/tools run for real, as this user, on a temporary home).

const INSTALL = fileURLToPath(new URL("../../install/", import.meta.url));
const read = (path: string) => readFileSync(`${INSTALL}${path}`, "utf8");
const base = mkdtempSync(join(tmpdir(), "neo-home-stage-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const stage = read("stages/73-files.sh");
const SECTION = "# ---- the login user's folders in the home folder";
const section = stage.slice(stage.indexOf(SECTION));
let n = 0;

function run(home: string, extra = "") {
	const script = [
		"set -euo pipefail",
		`HERE='${INSTALL.replace(/\/$/, "")}'`,
		"files_login_user=user",
		`getent() { echo "user:x:1000:1000::${home}:/bin/bash"; }`,
		'setsid() { shift; "$@"; }',
		'runuser() { shift 3; "$@"; }',
		'log() { echo "log: $*"; }',
		'warn() { echo "warn: $*"; }',
		section,
		extra,
	].join("\n");
	return spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
}
const newHome = () => {
	n += 1;
	const home = join(base, `home-${n}`);
	mkdirSync(home);
	return home;
};

describe("stage 73: the login user's folders", () => {
	test("makes the folders once and says so, and says nothing the second time", () => {
		const home = newHome();
		const first = run(home);
		expect(first.status, first.stderr).toBe(0);
		expect(first.stdout).toContain("log: home folder of user:");
		expect(readdirSync(home).sort()).toEqual([
			".neo",
			"Documents",
			"Downloads",
			"Pictures",
		]);
		expect(readdirSync(join(home, ".neo")).sort()).toEqual([
			"deploy",
			"logs",
			"uploads",
		]);
		expect(lstatSync(join(home, ".neo")).mode & 0o777).toBe(0o700);
		const second = run(home);
		expect(second.status).toBe(0);
		expect(second.stdout).toBe("");
	});

	test("an existing Pictures link and a Documents folder with a file are left as they are", () => {
		const home = newHome();
		const elsewhere = join(base, `pics-${n}`);
		mkdirSync(elsewhere);
		symlinkSync(elsewhere, join(home, "Pictures"));
		mkdirSync(join(home, "Documents"));
		writeFileSync(join(home, "Documents", "a.txt"), "keep");
		const done = run(home);
		expect(done.status).toBe(0);
		expect(lstatSync(join(home, "Pictures")).isSymbolicLink()).toBe(true);
		expect(readdirSync(elsewhere)).toEqual([]);
		expect(readFileSync(join(home, "Documents", "a.txt"), "utf8")).toBe("keep");
		expect(existsSync(join(home, "Downloads"))).toBe(true);
	});

	test("a home folder that is not there, or is a link, is said and nothing is made", () => {
		const missing = join(base, "no-such-home");
		expect(run(missing).stdout).toMatch(/^warn: .*not a plain folder/);
		const target = newHome();
		const link = join(base, `home-link-${n}`);
		symlinkSync(target, link);
		expect(run(link).stdout).toMatch(/^warn: .*not a plain folder/);
		expect(readdirSync(target)).toEqual([]);
	});

	test("a failing script is a warning and does not stop the install", () => {
		const home = newHome();
		const done = run(
			home,
			// the function is called after the section: make runuser fail for it
			'runuser() { return 1; }; files_home_tidy /somewhere || echo "returned $?"',
		);
		expect(done.status).toBe(0);
		expect(done.stdout).toContain("warn: could not tidy");
	});

	test("files_home_tidy keeps the newest 3 deploys, as the login user", () => {
		const home = newHome();
		run(home);
		const deploy = join(home, ".neo", "deploy");
		for (let i = 1; i <= 5; i++) {
			mkdirSync(join(deploy, `neo-${i}`, "neo"), { recursive: true });
			const then = Date.now() / 1000 - (20 - i) * 86400;
			utimesSync(join(deploy, `neo-${i}`), then, then);
		}
		const done = run(home, `files_home_tidy '${deploy}/neo-5/neo'`);
		expect(done.status, done.stderr).toBe(0);
		expect(readdirSync(deploy).sort()).toEqual(["neo-3", "neo-4", "neo-5"]);
	});

	test("root writes nothing in the home folder itself: every file operation of the section goes through the scripts run as the login user", () => {
		const code = section
			.split("\n")
			.filter((line) => !line.trim().startsWith("#"))
			.join("\n");
		expect(code).not.toMatch(
			/\b(mkdir|install -d|chown|chmod|rm|mv|cp|ln|touch|tee)\b/,
		);
		expect(code).toMatch(/runuser -u "\$files_login_user" -- bash -s --/);
	});
});

describe("install.sh", () => {
	const installer = read("install.sh");

	test("tidies ~/.neo after the stages and before the checks, with the folder it runs from", () => {
		const call = installer.indexOf('files_home_tidy "$RELEASE_SRC"');
		expect(call).toBeGreaterThan(installer.indexOf("for stage in"));
		expect(call).toBeLessThan(
			installer.indexOf('log "checking the installation"'),
		);
	});

	test("the tools are in the release's required files", () => {
		const required = read("release/verify-tarball.sh");
		expect(required).toContain("install/tools/home-folders.sh");
		expect(required).toContain("install/tools/home-tidy.sh");
	});
});
