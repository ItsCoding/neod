import { spawnSync } from "node:child_process";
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
	RELEASE: "success",
	REAL_HOST: "success",
	E2E: "success",
};

describe("scripts/ci-heavy-summary.sh", () => {
	it("is green only when the run was wanted and everything succeeded", () => {
		const r = run(green);
		expect(r.status).toBe(0);
		expect(r.out).toContain("All real-host shards and all e2e jobs succeeded");
	});

	it.each(["failure", "cancelled", "skipped"])(
		"is not green when the real-host shards ended with %s",
		(result) => {
			const r = run({ ...green, REAL_HOST: result });
			expect(r.status).toBe(1);
			expect(r.out).toContain(`real-host shards ended with '${result}'`);
		},
	);

	it.each(["failure", "cancelled", "skipped"])(
		"is not green when the e2e jobs ended with %s",
		(result) => {
			const r = run({ ...green, E2E: result });
			expect(r.status).toBe(1);
			expect(r.out).toContain(`e2e jobs ended with '${result}'`);
		},
	);

	it("is not green when the release build did not succeed (the shards then skip)", () => {
		const r = run({
			...green,
			RELEASE: "failure",
			REAL_HOST: "skipped",
		});
		expect(r.status).toBe(1);
		expect(r.out).toContain("release build ended with 'failure'");
	});

	it("does not claim success when the run was not wanted (draft without the label)", () => {
		const r = run({
			GATE: "success",
			WANTED: "false",
			RELEASE: "skipped",
			REAL_HOST: "skipped",
			E2E: "skipped",
		});
		expect(r.status).toBe(1);
		expect(r.out).toContain("were not started");
		expect(r.out).not.toContain("All real-host shards");
	});

	it("is not green when the gate itself failed", () => {
		const r = run({ ...green, GATE: "failure", WANTED: "" });
		expect(r.status).toBe(1);
	});

	it("is not green without any input", () => {
		expect(run({}).status).toBe(1);
	});
});
