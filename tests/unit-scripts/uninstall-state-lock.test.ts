import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash.js";

// install/uninstall.sh on a host with the encrypted state volume (review I11). The refusal comes before anything changes and before
// the root check, so it runs here as an ordinary user against a fake root that only holds /etc/neo/state-lock.conf.

const UNINSTALL = fileURLToPath(
	new URL("../../install/uninstall.sh", import.meta.url),
);

let base: string;
beforeAll(() => {
	base = mkdtempSync(join(tmpdir(), "neo-uninstall-lock-"));
});
afterAll(() => {
	rmSync(base, { recursive: true, force: true });
});

function run(args: string[], configured: boolean) {
	const root = mkdtempSync(join(base, "r-"));
	if (configured) {
		mkdirSync(join(root, "etc/neo"), { recursive: true });
		writeFileSync(join(root, "etc/neo/state-lock.conf"), "{}");
	}
	return spawnSync(TEST_BASH, [UNINSTALL, ...args], {
		encoding: "utf8",
		env: { PATH: process.env.PATH ?? "", NEO_STATE_LOCK_ROOT: root },
	});
}

describe("uninstall.sh and the state lock", () => {
	test("refuses on a host with the state lock, says why and what to do, and changes nothing", () => {
		const r = run([], true);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("encrypted state volume configured");
		expect(r.stderr).toContain("cannot be unlocked");
		expect(r.stderr).toContain("--keep-state-lock");
		expect(r.stdout).toBe("");
	});

	test("--purge-data is refused with the state lock, also with the explicit flag (it would delete files of the volume)", () => {
		expect(run(["--purge-data", "--yes"], true).status).toBe(1);
		const r = run(["--keep-state-lock", "--purge-data", "--yes"], true);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("--purge-data cannot be used");
	});

	test("the explicit flag gets past the refusal (the next thing it asks for is root)", () => {
		const r = run(["--keep-state-lock"], true);
		expect(r.stderr).not.toContain("cannot be unlocked");
		expect(r.stderr).toContain("run as root");
	});

	test("without the state lock the flag changes nothing and the old behaviour stays (it asks for root)", () => {
		for (const args of [[], ["--keep-state-lock"]]) {
			const r = run(args, false);
			expect(r.stderr).not.toContain("encrypted state volume");
			expect(r.stderr).toContain("run as root");
		}
	});

	test("an unknown option still prints the usage, with the new flag", () => {
		const r = run(["--nope"], true);
		expect(r.status).toBe(2);
		expect(r.stderr).toContain("[--keep-state-lock]");
	});

	test("/opt/neo is only ever removed through remove_opt_dir, which leaves it on a host with the lock", () => {
		const text = readFileSync(UNINSTALL, "utf8");
		const raw = text.split("\n").filter((l) => /rm -rf "\$NEO_OPT"/.test(l));
		expect(raw).toHaveLength(1);
		const fn = /remove_opt_dir\(\) \{[^}]*\}/.exec(text)?.[0] ?? "";
		expect(fn).toContain("state_lock_configured");
		expect(fn).toContain('rm -rf "$NEO_OPT"');
		expect(text.match(/^\s*remove_opt_dir$/gm)).toHaveLength(2);
	});

	test("the final message of a lock host says that the lock page's certificate copy is no longer refreshed (review m11)", () => {
		const text = readFileSync(UNINSTALL, "utf8");
		const i = text.indexOf("the lock page's certificate copy");
		expect(i).toBeGreaterThan(0);
		// said only on a host with the lock, and with what to do about it
		const before = text.slice(Math.max(0, i - 300), i);
		expect(before).toContain("state_lock_configured");
		const msg = text.slice(i, i + 700);
		expect(msg).toContain("90 days");
		expect(msg).toContain("ssh still works");
	});

	test("shellcheck is clean", () => {
		const v = spawnSync("shellcheck", ["--version"], { encoding: "utf8" });
		if (v.status !== 0) return;
		const out = spawnSync(
			"shellcheck",
			["-x", "-P", dirname(UNINSTALL), UNINSTALL],
			{ encoding: "utf8" },
		);
		expect(out.stdout + out.stderr).toBe("");
		expect(out.status).toBe(0);
	});
});
