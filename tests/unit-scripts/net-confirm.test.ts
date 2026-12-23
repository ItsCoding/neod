import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// install/bin/neo-net-confirm with fake system commands and a temp state directory. The apply unit is "active" for as many
// polls as FAKE_ACTIVE_POLLS says; the fake `sleep` is where a test makes things happen while the script waits.

const script = fileURLToPath(
	new URL("../../install/bin/neo-net-confirm", import.meta.url),
);

let work: string;
let bin: string;
let state: string;
let run: string;
let backup: string;
let log: string;

function fake(name: string, body: string): void {
	writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
	chmodSync(join(bin, name), 0o755);
}

beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), "neo-net-confirm-"));
	bin = join(work, "bin");
	state = join(work, "state");
	run = join(work, "run");
	backup = join(state, "backup-1");
	log = join(work, "log.txt");
	mkdirSync(bin);
	mkdirSync(backup, { recursive: true });
	fake("id", "echo 0");
	fake("flock", `echo "flock $*" >>"${log}"`);
	// install -d -m 0700 -o root -g root DIR: the last argument is the directory.
	fake("install", 'for last; do :; done; mkdir -p "$last"');
	// is-active: the unit counts down the polls it stays active for; the number is kept in a file.
	fake(
		"systemctl",
		`echo "systemctl $*" >>"${log}"\n` +
			`if [ "$1" = is-active ]; then\n` +
			`  n=$(cat "${work}/polls" 2>/dev/null || echo "\${FAKE_ACTIVE_POLLS:-0}")\n` +
			`  if [ "$n" -gt 0 ]; then echo $((n - 1)) >"${work}/polls"; exit 0; fi\n` +
			`  exit 3\n` +
			`fi\n` +
			`exit 0`,
	);
	// sleep: counts, and runs the test's hook (a marker appearing, say) after the n-th second.
	fake(
		"sleep",
		`echo "sleep $*" >>"${log}"\n` +
			`if [ -n "\${FAKE_AFTER_SLEEPS:-}" ] && [ "$(grep -c '^sleep' "${log}")" -ge "$FAKE_AFTER_SLEEPS" ]; then eval "$FAKE_HOOK"; fi`,
	);
	writeFileSync(
		join(state, "pending"),
		`${backup}\n${Math.floor(Date.now() / 1000) + 120}\n`,
	);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function confirm(env: Record<string, string> = {}) {
	const r = spawnSync("bash", [script], {
		encoding: "utf8",
		timeout: 20_000,
		env: {
			PATH: `${bin}:${process.env.PATH ?? ""}`,
			NEO_NET_STATE: state,
			NEO_NET_RUN: run,
			...env,
		},
	});
	return { status: r.status, out: r.stdout, err: r.stderr };
}
const calls = (): string[] =>
	existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
const sleeps = () => calls().filter((c) => c.startsWith("sleep")).length;

describe("neo-net-confirm", () => {
	it("confirms a change that is applied, at once, and stops the rollback timer", () => {
		writeFileSync(join(backup, "applied"), "");
		const r = confirm();
		expect(r.status, r.err).toBe(0);
		expect(r.out.trim()).toBe("confirmed");
		expect(existsSync(join(state, "pending"))).toBe(false);
		expect(existsSync(join(run, "confirmed"))).toBe(true);
		expect(calls()).toContain(
			"systemctl stop neo-net-rollback.timer neo-net-rollback-budget.timer",
		);
		expect(sleeps()).toBe(0);
		expect(r.err).not.toContain("waiting");
	});

	it("waits while the apply unit runs, says that it waits, and confirms once `applied` is there", () => {
		const r = confirm({
			FAKE_ACTIVE_POLLS: "100",
			FAKE_AFTER_SLEEPS: "3",
			FAKE_HOOK: `touch "${backup}/applied"`,
		});
		expect(r.status, r.err).toBe(0);
		expect(r.out.trim()).toBe("confirmed");
		expect(sleeps()).toBe(3);
		expect(r.err).toContain("waiting for the bridge to come up");
		// The wait holds no lock (a failing apply takes it to roll back); the decision is taken under it, and only then are
		// the timers stopped (both: the apply phase's and the window's).
		const seq = calls();
		const lastSleep = seq.lastIndexOf("sleep 1");
		const lock = seq.indexOf("flock 9");
		const stop = seq.indexOf(
			"systemctl stop neo-net-rollback.timer neo-net-rollback-budget.timer",
		);
		expect(lock).toBeGreaterThan(lastSleep);
		expect(stop).toBeGreaterThan(lock);
	});

	it("refuses under the lock, and stops no timer", () => {
		const r = confirm({ FAKE_ACTIVE_POLLS: "0" });
		expect(r.status).toBe(1);
		expect(calls()).toContain("flock 9");
		expect(calls().some((c) => c.startsWith("systemctl stop"))).toBe(false);
	});

	it("gives up after 90 s of a unit that still runs: exit 1, nothing confirmed, the timer untouched", () => {
		const r = confirm({ FAKE_ACTIVE_POLLS: "1000" });
		expect(r.status).toBe(1);
		expect(sleeps()).toBe(90);
		expect(r.err).toContain("still being set up");
		expect(existsSync(join(state, "pending"))).toBe(true);
		expect(existsSync(join(run, "confirmed"))).toBe(false);
		expect(calls()).not.toContain(
			"systemctl stop neo-net-rollback.timer neo-net-rollback-budget.timer",
		);
	});

	it("refuses when the apply unit has ended without `applied` and without a rollback; the timer stays armed", () => {
		const r = confirm({ FAKE_ACTIVE_POLLS: "0" });
		expect(r.status).toBe(1);
		expect(r.err).toContain("did not finish");
		expect(r.err).toMatch(/in about \d+ s/);
		expect(r.err).toContain("run install.sh again");
		expect(existsSync(join(state, "pending"))).toBe(true);
		expect(existsSync(join(run, "confirmed"))).toBe(false);
		expect(calls()).not.toContain(
			"systemctl stop neo-net-rollback.timer neo-net-rollback-budget.timer",
		);
	});

	it("refuses when the unit ends during the wait without a marker", () => {
		const r = confirm({ FAKE_ACTIVE_POLLS: "2" });
		expect(r.status).toBe(1);
		expect(r.err).toContain("did not finish");
		expect(existsSync(join(state, "pending"))).toBe(true);
	});

	it("a rollback that finishes during the wait ends it: nothing is waiting any more", () => {
		const r = confirm({
			FAKE_ACTIVE_POLLS: "100",
			FAKE_AFTER_SLEEPS: "2",
			FAKE_HOOK: `touch "${backup}/rolled-back"; rm -f "${state}/pending"`,
		});
		expect(r.status).toBe(1);
		expect(r.err).toContain("no bridge change is waiting for confirmation");
		expect(sleeps()).toBe(2);
		expect(existsSync(join(run, "confirmed"))).toBe(false);
	});

	it("does not confirm a change that was applied and then rolled back", () => {
		writeFileSync(join(backup, "applied"), "");
		writeFileSync(join(backup, "rolled-back"), "");
		const r = confirm();
		expect(r.status).toBe(1);
		expect(existsSync(join(run, "confirmed"))).toBe(false);
		expect(calls()).not.toContain(
			"systemctl stop neo-net-rollback.timer neo-net-rollback-budget.timer",
		);
	});

	it("does not confirm after a rollback that began and failed: `pending` stays, no timer is stopped, and the owner is told the state", () => {
		writeFileSync(join(backup, "applied"), "");
		writeFileSync(join(backup, "rollback-failed"), "");
		const r = confirm();
		expect(r.status).toBe(1);
		expect(r.out).not.toContain("confirmed");
		expect(r.err).toContain("began and did not finish");
		expect(r.err).toContain("half restored");
		expect(r.err).toContain("next boot");
		expect(r.err).toContain("rollback.sh --pending");
		expect(existsSync(join(state, "pending"))).toBe(true);
		expect(existsSync(join(run, "confirmed"))).toBe(false);
		expect(calls().some((c) => c.startsWith("systemctl stop"))).toBe(false);
	});

	it("a failed rollback that was repeated and finished is not in the way: only `rolled-back` counts, and there is nothing to confirm", () => {
		writeFileSync(join(backup, "applied"), "");
		writeFileSync(join(backup, "rollback-failed"), "");
		writeFileSync(join(backup, "rolled-back"), "");
		const r = confirm();
		expect(r.status).toBe(1);
		expect(r.err).not.toContain("half restored");
		expect(existsSync(join(run, "confirmed"))).toBe(false);
	});

	it("a marker without a backup line is not confirmed", () => {
		writeFileSync(join(state, "pending"), "");
		const r = confirm();
		expect(r.status).toBe(1);
		expect(existsSync(join(run, "confirmed"))).toBe(false);
	});

	it("says confirmed again when it was confirmed before, and says nothing waits otherwise", () => {
		rmSync(join(state, "pending"));
		const none = confirm();
		expect(none.status).toBe(1);
		expect(none.err).toContain("no bridge change is waiting for confirmation");
		mkdirSync(run);
		writeFileSync(join(run, "confirmed"), "");
		const again = confirm();
		expect(again.status).toBe(0);
		expect(again.out.trim()).toBe("confirmed");
	});

	it("needs root", () => {
		fake("id", "echo 1000");
		const r = confirm();
		expect(r.status).toBe(2);
		expect(r.err).toContain("must run as root");
	});
});
