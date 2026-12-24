import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// Line checks over the workflows that make up the pull-request CI and the full run (no YAML dependency, nothing is run).
// The rules they keep:
// - a push to a pull request starts only `Biome and types`;
// - the full run is started for a pull request by the label `real-host` (a pull_request event: GitHub ignores the checks of a
//   workflow_dispatch run when it judges a pull request), once, never by a push, never by another label;
// - a SKIPPED check counts as passing on GitHub, so nothing named like the verdict may be skipped by a condition.
const REPO = join(import.meta.dirname, "..", "..");
const read = (name: string): string =>
	readFileSync(join(REPO, ".github/workflows", name), "utf8");

/** The code lines (no comments) of a top-level block such as `on:` or `jobs:`. */
function block(text: string, key: string): string[] {
	const all = text.split("\n");
	const start = all.indexOf(`${key}:`);
	expect(start, `top-level ${key}`).toBeGreaterThan(-1);
	const out: string[] = [];
	for (const l of all.slice(start + 1)) {
		if (/^\S/.test(l) && !l.startsWith("#")) break;
		if (!l.trimStart().startsWith("#")) out.push(l);
	}
	return out;
}
const jobIds = (text: string): string[] =>
	block(text, "jobs")
		.map((l) => /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(l)?.[1])
		.filter((j): j is string => j !== undefined);
const triggers = (text: string): string[] =>
	block(text, "on")
		.map((l) => /^ {2}([a-z_]+):/.exec(l)?.[1])
		.filter((t): t is string => t !== undefined);
/** The lines of one job of a workflow. */
function job(text: string, id: string): string {
	const lines = block(text, "jobs");
	const start = lines.indexOf(`  ${id}:`);
	expect(start, id).toBeGreaterThan(-1);
	const next = lines.findIndex(
		(l, i) => i > start && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(l),
	);
	return lines.slice(start, next === -1 ? undefined : next).join("\n");
}

/** The workflow without its comment lines (the header comments name what the code must not contain). */
const code = (name: string): string =>
	read(name)
		.split("\n")
		.filter((l) => !l.trimStart().startsWith("#"))
		.join("\n");
const ci = code("ci.yml");
const full = code("real-host.yml");
const label = code("real-host-label.yml");

const VERDICT = "Real host and e2e: all green";
const TEST_JOBS = [
	"unit",
	"web",
	"state-lock",
	"takeout-worker",
	"release",
	"real-host",
	"e2e",
];

describe("ci.yml (every push to a pull request, and main)", () => {
	test("is only Biome and types", () => {
		expect(jobIds(ci)).toEqual(["lint"]);
		expect(ci).toContain("name: Biome and types");
		expect(ci).not.toMatch(/\bvitest\b|pnpm e2e|--shard/);
		expect(ci).not.toContain("Unit and contract tests");
		expect(ci).not.toContain("Web tests");
	});

	test("runs on a pull request (every push to it) and on a push to main, nothing else", () => {
		expect(triggers(ci).sort()).toEqual(["pull_request", "push"]);
		const on = block(ci, "on").join("\n");
		expect(on).toContain("branches: [main]");
		expect(on).not.toMatch(/types:/);
		expect(ci).not.toContain("pull_request_target");
	});

	test("a run on main has a group of its own and is never cancelled", () => {
		expect(ci).toContain("github.event.pull_request.number || github.run_id");
		expect(ci).toContain(
			"cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
		);
	});
});

describe("real-host.yml (the full run)", () => {
	test("never starts on a pull request itself: on main, by hand and when called", () => {
		expect(triggers(full).sort()).toEqual(
			["push", "workflow_call", "workflow_dispatch"].sort(),
		);
		expect(block(full, "on").join("\n")).toContain("branches: [main]");
		expect(full).not.toContain("pull_request_target");
		expect(full).not.toMatch(/secrets\./);
	});

	test("the shard counts are written once, in the gate", () => {
		expect(full).toContain('UNIT_SHARDS: "4"');
		expect(full).toContain('WEB_SHARDS: "3"');
		expect(full).toContain('REAL_HOST_SHARDS: "12"');
		expect(full).toContain('E2E_SHARDS: "3"');
		// no literal /4 or /3 shard in a command
		expect(full).not.toMatch(/--shard=\S*\/\d/);
	});

	test("the verdict needs every test job and the gate, and is never skipped", () => {
		const verdict = job(full, "all-green");
		expect(verdict).toContain(`name: "${VERDICT}"`);
		expect(verdict).toContain("if: always()");
		const needs = /needs:\s*\[([^\]]*)\]/.exec(verdict)?.[1];
		expect(needs?.split(",").map((s) => s.trim())).toEqual([
			"gate",
			...TEST_JOBS,
		]);
		for (const v of ["UNIT", "WEB", "STATE_LOCK", "TAKEOUT", "EARLIER_RUN"])
			expect(verdict).toContain(`${v}: \${{ needs.`);
	});

	test("every test job waits for the gate and runs only when it says so", () => {
		for (const id of TEST_JOBS) {
			const body = job(full, id);
			expect(body, id).toMatch(/needs: (gate|\[gate, release, built\])\n/);
			expect(body, id).toContain("if: needs.gate.outputs.run == 'true'");
		}
	});

	test("the real-host shards take `tsc -b` from one job of this run, of the same commit", () => {
		const built = job(full, "built");
		expect(built).toMatch(/needs: gate\n/);
		expect(built).toContain("if: needs.gate.outputs.run == 'true'");
		expect(built).toContain(
			"ref: ${{ github.event.pull_request.head.sha || github.sha }}",
		);
		expect(built).toContain("run: pnpm exec tsc -b");
		const shards = job(full, "real-host");
		expect(shards).not.toContain("tsc -b");
		expect(shards).toContain("name: tsc-output");
		// no artifact of another run
		expect(shards).not.toContain("run-id:");
	});

	test("a real-host shard asks vitest for its own files before it leaves the browser out", () => {
		const shards = job(full, "real-host");
		const shard =
			"--shard=${{ matrix.shard }}/${{ needs.gate.outputs.real_host_shards }}";
		// the listing and the run: the same split
		expect(shards.split(shard)).toHaveLength(3);
		expect(shards).toContain("vitest list --project integration-real");
		expect(shards).toContain("@playwright/test");
	});

	test("every test job tests the head commit of a pull request (a label run), else its own commit", () => {
		const ref = "ref: ${{ github.event.pull_request.head.sha || github.sha }}";
		for (const id of TEST_JOBS) {
			const body = job(full, id);
			const checkout =
				/uses: actions\/checkout@[^\n]*\n {8}with:\n((?: {10}[^\n]*\n)+)/.exec(
					`${body}\n`,
				);
			expect(checkout?.[1], id).toContain(ref);
		}
	});

	test("the gate decides in the tested script, from the event, with the workflow's own read-only token", () => {
		const gate = job(full, "gate");
		expect(gate).toContain("actions: read");
		expect(gate).toContain("GH_TOKEN: ${{ github.token }}");
		expect(gate).toContain("EVENT: ${{ github.event_name }}");
		expect(gate).toContain("scripts/ci-full-run-evidence.sh");
		expect(gate).toContain("printf 'run=true\\n'");
		expect(full).not.toMatch(/: write/);
	});

	test("a run on main is never cancelled, a run on a branch is replaced", () => {
		expect(full).toContain(
			"cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}",
		);
		expect(full).toContain("github.ref == 'refs/heads/main' && github.run_id");
	});
});

describe("real-host-label.yml (the label real-host on a pull request)", () => {
	test("starts only when a label is added, never on a push", () => {
		expect(triggers(label)).toEqual(["pull_request"]);
		expect(label).toContain("types: [labeled]");
		expect(label).not.toContain("pull_request_target");
		expect(label).not.toContain("draft");
		expect(label).not.toMatch(/synchronize|opened|reopened|ready_for_review/);
	});

	test("one caller job, and the condition for the label sits on it", () => {
		expect(jobIds(label)).toEqual(["full"]);
		const full1 = job(label, "full");
		expect(full1).toContain("if: github.event.label.name == 'real-host'");
		expect(full1).toContain("uses: ./.github/workflows/real-host.yml");
		expect(full1).toContain("actions: read");
		expect(label).not.toMatch(/concurrency:/);
	});

	test("the caller's name is not the verdict's, so the skipped job of another label satisfies nothing", () => {
		const callerName =
			/name: (Full run for a pull request with the label real-host)\n/.exec(
				label,
			)?.[1];
		expect(callerName).toBeDefined();
		expect(callerName).not.toContain(VERDICT);
		// the check as GitHub shows it: "<caller job> / <called job>"; the docs and the ruleset name it, so it is pinned here
		for (const doc of ["docs/contributing.md", "CLAUDE.md"])
			expect(readFileSync(join(REPO, doc), "utf8"), doc).toContain(
				`${callerName} / ${VERDICT}`,
			);
	});

	test("the full run has no condition on the label inside it", () => {
		expect(full).not.toContain("github.event.label");
		expect(full).not.toContain("event.action");
	});
});

describe("release.yml and nightly.yml use the same rule as the skip on main", () => {
	for (const file of ["release.yml", "nightly.yml"]) {
		test(file, () => {
			const t = read(file);
			expect(t).toContain("sh scripts/ci-full-run-evidence.sh");
			expect(t).toContain("grep -qx 'run=false'");
			expect(t).toContain("REPO: ${{ github.repository }}");
			expect(t).not.toContain("gh run list");
			expect(t).not.toContain("--workflow ci.yml");
		});
	}
});
