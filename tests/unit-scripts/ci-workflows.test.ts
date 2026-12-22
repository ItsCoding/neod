import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// Line checks over the workflows that make up the pull-request CI and the full run (no YAML dependency, nothing is run).
// The rule they keep: a push to a pull request starts only `Biome and types`; the test jobs, whose names main's ruleset requires,
// live in a workflow without a pull_request trigger (a SKIPPED check counts as passing on GitHub).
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

/** The workflow without its comment lines (the header comments name what the code must not contain). */
const code = (name: string): string =>
	read(name)
		.split("\n")
		.filter((l) => !l.trimStart().startsWith("#"))
		.join("\n");
const ci = code("ci.yml");
const full = code("real-host.yml");
const label = code("real-host-label.yml");

describe("ci.yml (every push to a pull request)", () => {
	test("is only Biome and types", () => {
		expect(jobIds(ci)).toEqual(["lint"]);
		expect(ci).toContain("name: Biome and types");
		expect(triggers(ci)).toEqual(["pull_request"]);
		expect(block(ci, "on").join("\n")).not.toMatch(/types:/);
	});

	test("has none of the required test names or a test run", () => {
		expect(ci).not.toContain("Unit and contract tests");
		expect(ci).not.toContain("Web tests");
		expect(ci).not.toMatch(/\bvitest\b|pnpm e2e|--shard/);
	});
});

describe("real-host.yml (the full run)", () => {
	test("never starts on a pull request, only by hand, on main and when called", () => {
		expect(triggers(full).sort()).toEqual(
			["push", "workflow_call", "workflow_dispatch"].sort(),
		);
		expect(block(full, "on").join("\n")).toContain("branches: [main]");
		expect(full).not.toContain("pull_request_target");
		expect(full).not.toMatch(/secrets\./);
	});

	test("the names that main requires come out unprefixed from the matrix and the gate's counts", () => {
		expect(full).toContain(
			"name: Unit and contract tests (${{ matrix.shard }}/${{ needs.gate.outputs.unit_shards }})",
		);
		expect(full).toContain(
			"name: Web tests (${{ matrix.shard }}/${{ needs.gate.outputs.web_shards }})",
		);
		expect(full).toContain('UNIT_SHARDS: "4"');
		expect(full).toContain('WEB_SHARDS: "3"');
		expect(full).toContain('REAL_HOST_SHARDS: "12"');
		expect(full).toContain('E2E_SHARDS: "3"');
		// the counts are written once: no literal /4 or /3 shard in a command
		expect(full).not.toMatch(/--shard=\S*\/\d/);
	});

	test("the verdict needs every test job and the gate", () => {
		const needs = /all-green:[\s\S]*?needs: \[([^\]]*)\]/.exec(full)?.[1];
		expect(needs?.split(",").map((s) => s.trim())).toEqual([
			"gate",
			"unit",
			"web",
			"state-lock",
			"release",
			"real-host",
			"e2e",
		]);
		for (const v of ["UNIT", "WEB", "STATE_LOCK", "EARLIER_RUN"])
			expect(full).toContain(`${v}: \${{ needs.`);
	});

	test("every test job waits for the gate and runs only when it says so", () => {
		for (const id of [
			"unit",
			"web",
			"state-lock",
			"release",
			"real-host",
			"e2e",
		]) {
			const lines = block(full, "jobs");
			const start = lines.indexOf(`  ${id}:`);
			expect(start, id).toBeGreaterThan(-1);
			const next = lines.findIndex(
				(l, i) => i > start && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(l),
			);
			const body = lines
				.slice(start, next === -1 ? undefined : next)
				.join("\n");
			expect(body, id).toMatch(/needs: (gate|\[gate, release\])\n/);
			expect(body, id).toContain("if: needs.gate.outputs.run == 'true'");
		}
	});

	test("the gate reads the runs with the workflow's own read-only token and only on a push", () => {
		expect(full).toContain("actions: read");
		expect(full).toContain("GH_TOKEN: ${{ github.token }}");
		expect(full).toContain('if [ "$EVENT" = push ]; then');
		expect(full).toContain("scripts/ci-full-run-evidence.sh");
		expect(full).not.toMatch(/: write/);
	});

	test("a run on main is never cancelled, a run on a branch is replaced", () => {
		expect(full).toContain(
			"cancel-in-progress: ${{ github.ref != 'refs/heads/main' }}",
		);
		expect(full).toContain("github.ref == 'refs/heads/main' && github.run_id");
	});
});

describe("real-host-label.yml (fork pull requests)", () => {
	test("starts the full run once, only when the label is added, drafts or not", () => {
		expect(triggers(label)).toEqual(["pull_request"]);
		expect(label).toContain("types: [labeled]");
		expect(label).toContain("if: github.event.label.name == 'real-host'");
		expect(label).not.toContain("draft");
		expect(label).toContain("uses: ./.github/workflows/real-host.yml");
		expect(label).not.toContain("pull_request_target");
	});
});

describe("release.yml and nightly.yml read the full run, not ci.yml", () => {
	for (const file of ["release.yml", "nightly.yml"]) {
		test(file, () => {
			const t = read(file);
			expect(t).toContain("--workflow real-host.yml --commit");
			expect(t).not.toContain("--workflow ci.yml");
		});
	}
});
