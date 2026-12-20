import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// neo_account_guard of install/lib.sh (called by stage 10): an existing account called neo that can log in stops the
// installer; the service user a first run created (nologin) does not. `getent` is replaced by a shell function.
const lib = join(import.meta.dirname, "..", "..", "install", "lib.sh");

function guard(passwdLine: string | null) {
	const getent =
		passwdLine === null
			? "getent() { return 2; }"
			: `getent() { printf '%s\\n' '${passwdLine}'; }`;
	const r = spawnSync(
		"bash",
		["-c", `. '${lib}'; ${getent}; neo_account_guard; echo reached`],
		{ encoding: "utf8" },
	);
	return { status: r.status, out: r.stdout.trim(), err: r.stderr };
}

describe("neo_account_guard", () => {
	test("no account called neo: nothing to say", () => {
		expect(guard(null)).toMatchObject({ status: 0, out: "reached" });
	});

	test.each([
		"/usr/sbin/nologin",
		"/sbin/nologin",
		"/bin/false",
		"/usr/bin/false",
	])("the service user with shell %s (a re-run) passes", (shell) => {
		expect(guard(`neo:x:998:998::/var/lib/neo:${shell}`)).toMatchObject({
			status: 0,
			out: "reached",
		});
	});

	test.each(["/bin/bash", "/bin/sh", "/usr/bin/zsh", ""])(
		"a login account with shell %j stops the installer",
		(shell) => {
			const r = guard(`neo:x:1000:1000:Neo Person:/home/neo:${shell}`);
			expect(r.status).toBe(1);
			expect(r.out).toBe("");
			expect(r.err).toContain("error: an account named neo already exists");
			expect(r.err).toContain("Nothing was changed");
			expect(r.err).toContain("usermod -l NEWNAME -d /home/NEWNAME -m neo");
			expect(r.err).toContain("groupmod -n NEWNAME neo");
			expect(r.err).toContain("/home/neo");
			expect(r.err).toContain("choose a login name other than neo");
		},
	);
});
