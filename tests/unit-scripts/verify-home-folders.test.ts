import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// verify.sh on the login user's folders in the home folder: all there passes, a missing one fails, a link in place of ~/.neo
// fails, a loose mode of ~/.neo is a warning only, and a link named Pictures is fine. The functions are cut out of verify.sh;
// `stat` and `getent` are stand-ins (the real ones are GNU only).
const verify = readFileSync(
	join(import.meta.dirname, "..", "..", "install", "verify.sh"),
	"utf8",
);
function fn(name: string): string {
	const m = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m").exec(
		verify,
	);
	if (!m) throw new Error(`${name} is not in verify.sh`);
	return m[0];
}

const base = mkdtempSync(join(tmpdir(), "neo-verify-home-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
let n = 0;

function made(skip: string[] = []) {
	n += 1;
	const home = join(base, `home-${n}`);
	mkdirSync(home);
	for (const name of ["Documents", "Downloads", "Pictures"]) {
		if (!skip.includes(name)) mkdirSync(join(home, name));
	}
	for (const name of ["", "deploy", "logs", "uploads"]) {
		if (!skip.includes(`.neo/${name}`)) {
			mkdirSync(join(home, ".neo", name), { recursive: true });
		}
	}
	return home;
}

function verifyHome(home: string, owner = "user", mode = "700") {
	const script = [
		"PASSED=0 FAILED=0",
		`getent() { echo "user:x:1000:1000::${home}:/bin/bash"; }`,
		`stat() { case "$2" in %U) echo '${owner}' ;; %a) echo '${mode}' ;; esac; }`,
		fn("pass"),
		fn("fail"),
		fn("warn_check"),
		fn("check"),
		fn("home_neo_dir_ok"),
		fn("home_folders_verify"),
		"home_folders_verify user",
		'echo "failed=$FAILED passed=$PASSED"',
	].join("\n");
	const run = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
	return run.stdout.split("\n").filter(Boolean);
}

describe("verify.sh: the login user's folders in the home folder", () => {
	test("everything there, private and the user's: seven passes", () => {
		const out = verifyHome(made());
		expect(out.at(-1)).toBe("failed=0 passed=7");
		expect(out.filter((l) => l.startsWith("WARN"))).toEqual([]);
	});

	test("a missing Documents fails", () => {
		const out = verifyHome(made(["Documents"]));
		expect(out.some((l) => /^FAIL .*Documents/.test(l))).toBe(true);
		expect(out.at(-1)).toBe("failed=1 passed=6");
	});

	test("a link named Pictures that leads to a folder passes", () => {
		const home = made(["Pictures"]);
		mkdirSync(join(base, `pictures-target-${n}`));
		symlinkSync(join(base, `pictures-target-${n}`), join(home, "Pictures"));
		expect(verifyHome(home).at(-1)).toBe("failed=0 passed=7");
	});

	test("a missing ~/.neo/uploads fails", () => {
		const out = verifyHome(made([".neo/uploads"]));
		expect(out.some((l) => /^FAIL .*uploads/.test(l))).toBe(true);
	});

	test("~/.neo as a link fails (nothing below it is trusted)", () => {
		const home = made([".neo/", ".neo/deploy", ".neo/logs", ".neo/uploads"]);
		mkdirSync(join(base, `neo-target-${n}`));
		symlinkSync(join(base, `neo-target-${n}`), join(home, ".neo"));
		const out = verifyHome(home);
		expect(out.some((l) => /^FAIL .*\.neo is a plain folder/.test(l))).toBe(
			true,
		);
	});

	test("somebody else's ~/.neo fails", () => {
		const out = verifyHome(made(), "root");
		expect(out.at(-1)).toMatch(/^failed=4 /);
	});

	test("a loose mode is a warning that says how to fix it, never a failure", () => {
		const out = verifyHome(made(), "user", "755");
		expect(out.at(-1)).toBe("failed=0 passed=7");
		const warns = out.filter((l) => l.startsWith("WARN"));
		expect(warns).toHaveLength(4);
		expect(warns[0]).toMatch(/left as it is.*chmod 700/);
	});

	test("a login user without a home folder says nothing", () => {
		expect(verifyHome(join(base, "no-home"))).toEqual(["failed=0 passed=0"]);
	});
});
