import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const script = join(
	import.meta.dirname,
	"../../scripts/ci-full-run-evidence.sh",
);
const dir = mkdtempSync(join(tmpdir(), "ci-evidence-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const SHA = "a".repeat(40);
const REPO = "owner/repo";

const good = {
	id: 1001,
	head_sha: SHA,
	status: "completed",
	conclusion: "success",
	event: "workflow_dispatch",
	path: ".github/workflows/real-host.yml",
	created_at: "2026-12-22T10:00:00Z",
	repository: { full_name: REPO },
	head_repository: { full_name: REPO },
};

let n = 0;
const decide = (
	runs: unknown,
	env: Record<string, string> = {},
	raw?: string,
) => {
	const file = join(dir, `runs-${n++}.json`);
	writeFileSync(
		file,
		raw ?? JSON.stringify({ workflow_runs: runs as unknown[] }),
	);
	const r = spawnSync("sh", [script, file], {
		env: {
			PATH: process.env.PATH ?? "",
			SHA,
			REPO,
			SELF: "999",
			...env,
		},
		encoding: "utf8",
	});
	return { status: r.status, out: r.stdout };
};

describe("scripts/ci-full-run-evidence.sh", () => {
	it("does not repeat the tests when this commit has a successful run by hand", () => {
		const r = decide([good]);
		expect(r.status).toBe(0);
		expect(r.out).toBe(
			"run=false\nearlier_run=https://github.com/owner/repo/actions/runs/1001\n",
		);
	});

	it("links the newest of several successful runs", () => {
		const r = decide([
			good,
			{ ...good, id: 1002, created_at: "2026-12-22T11:00:00Z" },
		]);
		expect(r.out).toContain("/actions/runs/1002\n");
	});

	it.each([
		["another commit", { head_sha: "b".repeat(40) }],
		["a failed run", { conclusion: "failure" }],
		["a cancelled run", { conclusion: "cancelled" }],
		["a run that is still going", { status: "in_progress", conclusion: null }],
		["a skipped run", { conclusion: "skipped" }],
		["a pull request run (no full run)", { event: "pull_request" }],
		["a push run", { event: "push" }],
		["another workflow", { path: ".github/workflows/ci.yml" }],
		["a run of another repository", { repository: { full_name: "x/y" } }],
		["a run from a fork's branch", { head_repository: { full_name: "x/y" } }],
		["this very run", { id: 999 }],
	])("runs the tests for %s", (_name, change) => {
		expect(decide([{ ...good, ...change }]).out).toBe("run=true\n");
	});

	it("runs the tests when there is no run at all", () => {
		expect(decide([]).out).toBe("run=true\n");
		expect(decide(undefined, {}, "{}").out).toBe("run=true\n");
	});

	it.each([
		["not json", {}, "<html>502</html>"],
		["empty", {}, ""],
		["no SHA", { SHA: "" }, undefined],
		["a short SHA", { SHA: "abc123" }, undefined],
		["a SHA with other characters", { SHA: `${"a".repeat(39)};` }, undefined],
		["no repository", { REPO: "" }, undefined],
	])("runs the tests on doubt: %s", (_name, env, raw) => {
		const r = decide([good], env, raw);
		expect(r.status).toBe(0);
		expect(r.out).toBe("run=true\n");
	});

	it("runs the tests when the runs file is missing", () => {
		const r = spawnSync("sh", [script, join(dir, "nope.json")], {
			env: { PATH: process.env.PATH ?? "", SHA, REPO },
			encoding: "utf8",
		});
		expect(r.stdout).toBe("run=true\n");
	});

	it("never takes text of the answer into the output", () => {
		const r = decide([{ ...good, id: "1001\nrun=false" }]);
		expect(r.out).toBe("run=true\n");
	});
});
