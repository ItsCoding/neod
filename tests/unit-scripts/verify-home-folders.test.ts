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

// verify.sh on the login user's folders in the home folder: all there passes; every state that stage 73 leaves alone and only
// warns about (a missing folder, a link in place of ~/.neo, somebody else's folders, a home folder that is a link or not the
// user's) is a warning here too and never fails the install; a loose mode is a warning; a link named Pictures is fine. The
// functions are cut out of verify.sh; `stat` and `getent` are stand-ins (the real ones are GNU only).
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

function verifyHome(
	home: string,
	o: { homeOwner?: string; neoOwner?: string; mode?: string } = {},
) {
	const { homeOwner = "user", neoOwner = "user", mode = "700" } = o;
	const script = [
		"PASSED=0 FAILED=0",
		`getent() { echo "user:x:1000:1000::${home}:/bin/bash"; }`,
		`stat() { case "$2" in %U) case "$3" in */.neo|*/.neo/*) echo '${neoOwner}' ;; *) echo '${homeOwner}' ;; esac ;; %a) echo '${mode}' ;; esac; }`,
		fn("pass"),
		fn("fail"),
		fn("warn_check"),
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

	test("a missing Documents is a warning, never a failure", () => {
		const out = verifyHome(made(["Documents"]));
		expect(out.some((l) => /^WARN .*Documents is not there/.test(l))).toBe(
			true,
		);
		expect(out.at(-1)).toBe("failed=0 passed=6");
	});

	test("a link named Pictures that leads to a folder passes", () => {
		const home = made(["Pictures"]);
		mkdirSync(join(base, `pictures-target-${n}`));
		symlinkSync(join(base, `pictures-target-${n}`), join(home, "Pictures"));
		expect(verifyHome(home).at(-1)).toBe("failed=0 passed=7");
	});

	test("a missing ~/.neo/uploads is a warning, never a failure", () => {
		const out = verifyHome(made([".neo/uploads"]));
		expect(out.some((l) => /^WARN .*uploads is missing/.test(l))).toBe(true);
		expect(out.at(-1)).toBe("failed=0 passed=6");
	});

	test("~/.neo as a link is a warning that nothing below it is used, never a failure", () => {
		const home = made([".neo/", ".neo/deploy", ".neo/logs", ".neo/uploads"]);
		mkdirSync(join(base, `neo-target-${n}`));
		symlinkSync(join(base, `neo-target-${n}`), join(home, ".neo"));
		const out = verifyHome(home);
		const warns = out.filter((l) => l.startsWith("WARN"));
		expect(warns).toHaveLength(1);
		expect(warns[0]).toMatch(/\.neo is missing, a link or somebody else's/);
		expect(out.at(-1)).toBe("failed=0 passed=3");
	});

	test("somebody else's ~/.neo is a warning, never a failure", () => {
		const out = verifyHome(made(), { neoOwner: "root" });
		expect(out.filter((l) => l.startsWith("WARN"))).toHaveLength(1);
		expect(out.at(-1)).toBe("failed=0 passed=3");
	});

	test("a home folder that is not the user's (root-squash NFS) is one warning, never a failure", () => {
		const out = verifyHome(made(), { homeOwner: "nobody" });
		expect(out.filter((l) => l.startsWith("WARN"))).toHaveLength(1);
		expect(out[0]).toMatch(/home folder .* link or not owned by user/);
		expect(out.at(-1)).toBe("failed=0 passed=0");
	});

	test("a home folder that is a link is one warning, never a failure", () => {
		const home = join(base, `home-link-${n}`);
		mkdirSync(join(base, `home-real-${n}`));
		symlinkSync(join(base, `home-real-${n}`), home);
		const out = verifyHome(home);
		expect(out.filter((l) => l.startsWith("WARN"))).toHaveLength(1);
		expect(out.at(-1)).toBe("failed=0 passed=0");
	});

	test("a loose mode is a warning that says how to fix it, never a failure", () => {
		const out = verifyHome(made(), { mode: "755" });
		expect(out.at(-1)).toBe("failed=0 passed=7");
		const warns = out.filter((l) => l.startsWith("WARN"));
		expect(warns).toHaveLength(4);
		expect(warns[0]).toMatch(/left as it is.*chmod 700/);
	});

	test("a login user without a home folder says nothing", () => {
		expect(verifyHome(join(base, "no-home"))).toEqual(["failed=0 passed=0"]);
	});
});
