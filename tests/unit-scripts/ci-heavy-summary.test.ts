import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const script = join(import.meta.dirname, "../../scripts/ci-heavy-summary.sh");

const run = (env: Record<string, string>) => {
	const r = spawnSync("sh", [script], {
		env: { PATH: process.env.PATH ?? "", ...env },
		encoding: "utf8",
	});
	return { status: r.status, out: r.stdout + r.stderr };
};

const green = {
	GATE: "success",
	WANTED: "true",
	UNIT: "success",
	WEB: "success",
	STATE_LOCK: "success",
	TAKEOUT: "success",
	RELEASE: "success",
	REAL_HOST: "success",
	E2E: "success",
};

describe("scripts/ci-heavy-summary.sh", () => {
	it("is green only when the run was wanted and everything succeeded", () => {
		const r = run(green);
		expect(r.status).toBe(0);
		expect(r.out).toContain(
			"All unit, web, state-lock, Takeout worker, real-host and e2e jobs succeeded",
		);
	});

	it.each([
		["UNIT", "unit and contract shards"],
		["WEB", "web shards"],
		["STATE_LOCK", "state-lock tests"],
		["TAKEOUT", "Takeout worker tests"],
		["RELEASE", "release build"],
		["REAL_HOST", "real-host shards"],
		["E2E", "e2e jobs"],
	])("is not green when %s did not succeed", (key, name) => {
		for (const result of ["failure", "cancelled", "skipped", ""]) {
			const r = run({ ...green, [key]: result });
			expect(r.status).toBe(1);
			expect(r.out).toContain(`${name} ended with '${result || "unknown"}'`);
		}
	});

	it("is not green when the release build failed (the shards then skip)", () => {
		const r = run({ ...green, RELEASE: "failure", REAL_HOST: "skipped" });
		expect(r.status).toBe(1);
		expect(r.out).toContain("release build ended with 'failure'");
	});

	it("says plainly that the tests were not repeated and links the earlier run", () => {
		const url = "https://github.com/owner/repo/actions/runs/1001";
		const r = run({
			GATE: "success",
			WANTED: "false",
			EARLIER_RUN: url,
			UNIT: "skipped",
			WEB: "skipped",
			STATE_LOCK: "skipped",
			TAKEOUT: "skipped",
			RELEASE: "skipped",
			REAL_HOST: "skipped",
			E2E: "skipped",
		});
		expect(r.status).toBe(0);
		expect(r.out).toContain("The tests were NOT repeated");
		expect(r.out).toContain(url);
	});

	it("does not claim success when nothing ran and there is no earlier run", () => {
		const r = run({ ...green, WANTED: "false", UNIT: "skipped" });
		expect(r.status).toBe(1);
		expect(r.out).toContain("not started");
		expect(r.out).not.toContain("All unit");
	});

	it("is not green when the gate itself failed, even with an earlier run named", () => {
		const r = run({ ...green, GATE: "failure", WANTED: "", EARLIER_RUN: "x" });
		expect(r.status).toBe(1);
	});

	it("is not green without any input", () => {
		expect(run({}).status).toBe(1);
	});

	it("appends its lines to the job summary", () => {
		const dir = mkdtempSync(join(tmpdir(), "ci-summary-"));
		try {
			const file = join(dir, "summary.md");
			writeFileSync(file, "");
			run({ ...green, GITHUB_STEP_SUMMARY: file });
			expect(readFileSync(file, "utf8")).toContain("ok: web shards succeeded");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
