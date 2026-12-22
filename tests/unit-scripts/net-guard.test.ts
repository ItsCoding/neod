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
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// net_pending_guard of install/lib.sh with a fake systemctl (the rollback timers are "armed" when FAKE_TIMER=1) and a fake
// rollback.sh that only logs. The state folder and the net lib folder are the temp ones.

const lib = join(import.meta.dirname, "..", "..", "install", "lib.sh");

let work: string;
let state: string;
let backup: string;
let log: string;

beforeEach(() => {
	work = mkdtempSync(join(tmpdir(), "neo-net-guard-"));
	state = join(work, "state");
	backup = join(state, "backup-1");
	log = join(work, "log.txt");
	mkdirSync(backup, { recursive: true });
	mkdirSync(join(work, "bin"));
	mkdirSync(join(work, "netlib"));
	writeFileSync(join(state, "pending"), `${backup}\n9999999999\n`);
	writeFileSync(
		join(work, "bin", "systemctl"),
		`#!/bin/bash\n[ "\${FAKE_TIMER:-0}" = 1 ]\n`,
	);
	writeFileSync(
		join(work, "netlib", "rollback.sh"),
		`#!/bin/bash\necho "rollback $*" >>"${log}"\n`,
	);
	chmodSync(join(work, "bin", "systemctl"), 0o755);
	chmodSync(join(work, "netlib", "rollback.sh"), 0o755);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function guard(env: Record<string, string>) {
	const r = spawnSync(
		"bash",
		[
			"-c",
			`. '${lib}'; NEO_NET_STATE='${state}'; NEO_NET_LIB='${join(work, "netlib")}'; net_pending_guard`,
		],
		{
			encoding: "utf8",
			env: { PATH: `${join(work, "bin")}:${process.env.PATH ?? ""}`, ...env },
		},
	);
	return { status: r.status, out: r.stdout, err: r.stderr };
}
const rollbackRuns = () =>
	existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];

describe("net_pending_guard", () => {
	it("dies while a rollback timer is armed: the change waits for confirmation", () => {
		const r = guard({ FAKE_TIMER: "1" });
		expect(r.status).not.toBe(0);
		expect(r.err).toMatch(/waiting for confirmation \(\d+ s left/);
		expect(rollbackRuns()).toEqual([]);
	});

	it("restores first when the marker is there and no timer is", () => {
		const r = guard({ FAKE_TIMER: "0" });
		expect(r.status, r.err).toBe(0);
		expect(rollbackRuns()).toEqual(["rollback --pending"]);
	});

	it("a rollback that began and failed is restored again at once, also while a stale timer is armed (not 'waiting for confirmation')", () => {
		writeFileSync(join(backup, "rollback-failed"), "");
		const r = guard({ FAKE_TIMER: "1" });
		expect(r.status, r.err).toBe(0);
		expect(r.err).not.toContain("waiting for confirmation");
		expect(r.err).toContain("did not finish");
		expect(rollbackRuns()).toEqual(["rollback --pending"]);
	});

	it("does nothing without a marker", () => {
		rmSync(join(state, "pending"));
		const r = guard({ FAKE_TIMER: "1" });
		expect(r.status, r.err).toBe(0);
		expect(rollbackRuns()).toEqual([]);
	});
});
