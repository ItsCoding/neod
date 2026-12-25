import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// verify.sh's line about the limit on what Compose may open: the running server's own answer where there is one, else what was
// tried from the shell, said as such. The functions run here for real, cut out of verify.sh, with stubs for the host.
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

const dirs: string[] = [];
afterAll(() => {
	for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

interface Host {
	/** What neo.env has after `NEO_COMPOSE_WALL=`. */
	switchedTo?: string;
	worker?: boolean;
	/** What the running server left, if anything. */
	report?: string;
	/** Whether the kernel limits: the file outside /usr is refused. */
	limits?: boolean;
	capset?: boolean;
}

function line(host: Host): string {
	const dir = mkdtempSync(join(tmpdir(), "neo-verify-wall-"));
	dirs.push(dir);
	const report = join(dir, "compose-wall.json");
	if (host.report !== undefined) writeFileSync(report, host.report);
	const limits = host.limits ?? true;
	writeFileSync(join(dir, "switched"), host.switchedTo ?? "");
	const script = [
		"set -euo pipefail",
		"NEO_USER=neo",
		"NEO_ENV_FILE=/nowhere",
		`NEO_WALL_REPORT_FILE='${report}'`,
		`env_get() { cat '${join(dir, "switched")}'; }`,
		`neo_is_worker() { ${host.worker ? "true" : "false"}; }`,
		'pass() { echo "PASS $1"; }',
		'warn_check() { echo "WARN $1"; }',
		// the two tries: inside /usr always opens; /etc/passwd opens only where nothing is limited
		`setsid() { case "\${!#}" in /etc/passwd) return ${limits ? 1 : 0} ;; *) return 0 ;; esac; }`,
		`systemctl() { echo 'read write ${host.capset === false ? "" : "capset "}execve'; }`,
		fn("compose_wall_try"),
		fn("compose_wall_verify"),
		"compose_wall_verify",
	].join("\n");
	const r = spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" });
	expect(r.stderr).toBe("");
	expect(r.status).toBe(0);
	return r.stdout.trim();
}

describe("verify.sh on the limit of what Compose may open", () => {
	test.each(["off", '"off"', "'off'"])(
		"switched off (%s) is a warning, whatever the server said",
		(switchedTo) => {
			expect(line({ switchedTo, report: '{"on":true,"at":1}' })).toMatch(
				/^WARN Compose runs without its second protection: it is switched off/,
			);
		},
	);

	test("the server's own answer is what counts", () => {
		expect(line({ report: '{"on":true,"at":1}', limits: false })).toBe(
			"PASS neod limits what Compose may open (its own answer)",
		);
		expect(line({ report: '{"on":false,"why":"sandbox","at":1}' })).toMatch(
			/^WARN .*\(neod's own answer: sandbox\)/,
		);
	});

	test("without an answer it says what was tried, and looks at the unit", () => {
		expect(line({})).toMatch(
			/^PASS .*tried from this shell and neo\.service allows it; neod itself has not said yet/,
		);
		expect(line({ capset: false })).toMatch(/^WARN neo\.service does not let/);
		expect(line({ limits: false })).toMatch(
			/^WARN .*cannot limit it \(tried as neo from this shell\)/,
		);
	});

	test("a box is tried from the shell, which is how its job units run Compose", () => {
		expect(line({ worker: true, capset: false })).toMatch(/^PASS .*this box/);
		expect(line({ worker: true, limits: false })).toMatch(/^WARN /);
	});
});
