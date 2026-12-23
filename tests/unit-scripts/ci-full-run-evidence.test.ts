import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const script = join(
	import.meta.dirname,
	"../../scripts/ci-full-run-evidence.sh",
);
const golden = (name: string) =>
	JSON.parse(
		readFileSync(join(import.meta.dirname, "__golden__", name), "utf8"),
	) as { total_count: number; workflow_runs: Run[] };

const root = mkdtempSync(join(tmpdir(), "ci-evidence-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// A fake `gh api <url>`: the answer for the workflow named in the url comes from files that each test writes (a missing file is a
// failed call).
const bin = join(root, "bin");
mkdirSync(bin);
writeFileSync(
	join(bin, "gh"),
	[
		"#!/bin/sh",
		'case "$*" in',
		"*real-host-label.yml*) f=label.json ;;",
		"*real-host.yml*) f=full.json ;;",
		"*) exit 1 ;;",
		"esac",
		'cat "$FAKE_GH_DIR/$f"',
		"",
	].join("\n"),
);
chmodSync(join(bin, "gh"), 0o755);

type Run = Record<string, unknown> & { id: number };
type Answer = { workflow_runs?: Run[]; total_count?: number } | string;

// Real answers of the GitHub API (trimmed to the fields the script reads), recorded 2026-12-22/23 for this repository:
//  dispatch   one run started by hand (workflow_dispatch), success
//  push       the push run on main (success) and an OLD pull_request run of real-host.yml for the same commit (success)
//  labelCancelled  two runs of real-host-label.yml (event pull_request), both cancelled
//  labelSkipped    a label run of another label (conclusion skipped) and a cancelled one
// No label run has succeeded yet in this repository; where a test needs one, it takes a real label run and changes only the
// conclusion.
const REPO = "ItsCoding/neod";
const dispatch = golden("ci-runs-dispatch-d77e44b3.json");
const push = golden("ci-runs-push-a717a5d1.json");
const labelCancelled = golden("ci-runs-label-d2228955.json");
const labelSkipped = golden("ci-runs-label-57267542.json");
const SHA_DISPATCH = dispatch.workflow_runs[0]?.head_sha as string;
const SHA_PUSH = push.workflow_runs[0]?.head_sha as string;
const SHA_LABEL = labelCancelled.workflow_runs[0]?.head_sha as string;
const SHA_SKIPPED = labelSkipped.workflow_runs[0]?.head_sha as string;
const D = dispatch.workflow_runs[0] as Run;
const labelRun = (change: Record<string, unknown> = {}): Run => ({
	...(labelCancelled.workflow_runs[0] as Run),
	conclusion: "success",
	...change,
});
const wrap = (runs: Run[]) => ({
	total_count: runs.length,
	workflow_runs: runs,
});

let n = 0;
function decide(
	full: Answer | undefined,
	label: Answer | undefined,
	env: Record<string, string> = {},
) {
	const dir = join(root, `case-${n++}`);
	mkdirSync(dir);
	const put = (name: string, a: Answer | undefined) => {
		if (a === undefined) return;
		writeFileSync(
			join(dir, name),
			typeof a === "string" ? a : JSON.stringify(a),
		);
	};
	put("full.json", full);
	put("label.json", label);
	const r = spawnSync("sh", [script], {
		env: {
			PATH: `${bin}:${process.env.PATH ?? ""}`,
			FAKE_GH_DIR: dir,
			SHA: SHA_DISPATCH,
			REPO,
			SELF: "999",
			EVENT: "push",
			...env,
		},
		encoding: "utf8",
	});
	return { status: r.status, out: r.stdout };
}
const url = (id: number) =>
	`run=false\nearlier_run=https://github.com/${REPO}/actions/runs/${id}\n`;
const none = wrap([]);

describe("scripts/ci-full-run-evidence.sh, with the real answers of the API", () => {
	it("does not repeat the tests when the commit has a successful run by hand", () => {
		const r = decide(dispatch, none);
		expect(r.status).toBe(0);
		expect(r.out).toBe(url(51192495132));
	});

	it("counts the push run on main, and ignores the old pull_request run of real-host.yml for the same commit", () => {
		expect(decide(push, none, { SHA: SHA_PUSH }).out).toBe(url(51176423949));
		const old = wrap(
			push.workflow_runs.filter((r) => r.event === "pull_request"),
		);
		expect(old.workflow_runs).toHaveLength(1);
		expect(decide(old, none, { SHA: SHA_PUSH }).out).toBe("run=true\n");
	});

	it("runs the tests after cancelled label runs and after the label run of another label (skipped)", () => {
		expect(decide(none, labelCancelled, { SHA: SHA_LABEL }).out).toBe(
			"run=true\n",
		);
		expect(decide(none, labelSkipped, { SHA: SHA_SKIPPED }).out).toBe(
			"run=true\n",
		);
	});

	it("is not fooled by the skipped run of another label on top of a run that passed", () => {
		const skipped = labelSkipped.workflow_runs.find(
			(r) => r.conclusion === "skipped",
		) as Run;
		const later = {
			...skipped,
			head_sha: SHA_DISPATCH,
			run_started_at: "2030-01-01T00:00:00Z",
		};
		expect(decide(dispatch, wrap([later])).out).toBe(url(51192495132));
	});

	it("takes a successful run of the label workflow (event pull_request) for a branch of this repository", () => {
		const r = decide(none, wrap([labelRun()]), { SHA: SHA_LABEL });
		expect(r.out).toBe(url(51187069101));
	});

	it.each([
		["a fork's pull request", { head_repository: { full_name: "x/y" } }],
		["another repository", { repository: { full_name: "x/y" } }],
		["a push event of the label workflow", { event: "push" }],
		["a dispatch event of the label workflow", { event: "workflow_dispatch" }],
		["another workflow file", { path: ".github/workflows/ci.yml" }],
		["another commit", { head_sha: "b".repeat(40) }],
	])("runs the tests for a label run of %s", (_name, change) => {
		expect(decide(none, wrap([labelRun(change)]), { SHA: SHA_LABEL }).out).toBe(
			"run=true\n",
		);
	});
});

describe("which run decides", () => {
	const a = { ...D, id: 1, run_started_at: "2026-12-22T10:00:00Z" };
	const b = { ...a, id: 2, run_started_at: "2026-12-22T11:00:00Z" };

	it("links the newest of several successful runs", () => {
		expect(decide(wrap([a, b]), none).out).toBe(url(2));
	});

	it("runs the tests when a NEWER run of the same commit failed (dispatch or label)", () => {
		expect(decide(wrap([a, { ...b, conclusion: "failure" }]), none).out).toBe(
			"run=true\n",
		);
		expect(
			decide(
				wrap([a]),
				wrap([
					labelRun({
						head_sha: SHA_DISPATCH,
						conclusion: "failure",
						run_started_at: "2026-12-22T12:00:00Z",
					}),
				]),
			).out,
		).toBe("run=true\n");
		expect(decide(wrap([a, { ...b, conclusion: "timed_out" }]), none).out).toBe(
			"run=true\n",
		);
	});

	it("takes a newer success over an older failure", () => {
		expect(decide(wrap([{ ...a, conclusion: "failure" }, b]), none).out).toBe(
			url(2),
		);
	});

	it("a label success after a dispatch failure counts, and the other way round it does not", () => {
		const labelOk = labelRun({
			head_sha: SHA_DISPATCH,
			run_started_at: "2026-12-22T12:00:00Z",
		});
		expect(
			decide(wrap([{ ...a, conclusion: "failure" }]), wrap([labelOk])).out,
		).toBe(url(51187069101));
		expect(
			decide(
				wrap([
					{
						...a,
						run_started_at: "2026-12-22T13:00:00Z",
						conclusion: "failure",
					},
				]),
				wrap([labelOk]),
			).out,
		).toBe("run=true\n");
	});

	it.each(["cancelled", "skipped"])(
		"a newer %s run changes nothing",
		(conclusion) => {
			expect(decide(wrap([a, { ...b, conclusion }]), none).out).toBe(url(1));
		},
	);

	it("does not count a run that is still going, even with a conclusion in the answer", () => {
		expect(
			decide(
				wrap([{ ...a, status: "in_progress", conclusion: "success" }]),
				none,
			).out,
		).toBe("run=true\n");
		expect(
			decide(wrap([{ ...a, status: "in_progress", conclusion: null }]), none)
				.out,
		).toBe("run=true\n");
		expect(
			decide(wrap([a, { ...b, status: "in_progress", conclusion: null }]), none)
				.out,
		).toBe(url(1));
	});

	it.each([
		[
			"a successful run of a fork's branch",
			{ head_repository: { full_name: "x/y" } },
		],
		["a run of another repository", { repository: { full_name: "x/y" } }],
	])("runs the tests for %s, also when it is the newest", (_n, change) => {
		expect(decide(wrap([a, { ...b, ...change }]), none).out).toBe("run=true\n");
	});

	it.each([
		["a pull_request run of real-host.yml", { event: "pull_request" }],
		[
			"a push run of real-host.yml on another branch",
			{ event: "push", head_branch: "x" },
		],
		["a run of another workflow", { path: ".github/workflows/ci.yml" }],
		["a run of another commit", { head_sha: "b".repeat(40) }],
		["this very run", { id: 999 }],
	])("ignores %s", (_n, change) => {
		expect(decide(wrap([{ ...D, ...change }]), none).out).toBe("run=true\n");
	});
});

describe("doubt means run the tests", () => {
	it("no run at all", () => {
		expect(decide(none, none).out).toBe("run=true\n");
		expect(decide({}, {}).out).toBe("run=true\n");
	});

	it.each([
		["an event other than push", { EVENT: "workflow_dispatch" }],
		["a label run's event", { EVENT: "pull_request" }],
		["no SHA", { SHA: "" }],
		["a short SHA", { SHA: "abc123" }],
		["a SHA with other characters", { SHA: `${"a".repeat(39)};` }],
		["no repository", { REPO: "" }],
		["a repository without owner", { REPO: "neod" }],
	])("%s", (_n, env) => {
		// the runs carry the same bad value, so only the check of the input can refuse
		const bad = (env.SHA ?? SHA_DISPATCH) as string;
		const repo = (env.REPO ?? REPO) as string;
		const run = {
			...D,
			head_sha: bad,
			repository: { full_name: repo },
			head_repository: { full_name: repo },
		};
		const r = decide(wrap([run]), none, env);
		expect(r.status).toBe(0);
		expect(r.out).toBe("run=true\n");
	});

	it("the event guard alone refuses (everything else is good)", () => {
		expect(decide(dispatch, none, { EVENT: "workflow_dispatch" }).out).toBe(
			"run=true\n",
		);
		expect(decide(dispatch, none, { EVENT: "" }).out).toBe("run=true\n");
	});

	it("leaving EVENT out (release.yml, nightly.yml) is allowed", () => {
		const r = spawnSync("sh", [script], {
			env: {
				PATH: `${bin}:${process.env.PATH ?? ""}`,
				FAKE_GH_DIR: (() => {
					const dir = join(root, `case-${n++}`);
					mkdirSync(dir);
					writeFileSync(join(dir, "full.json"), JSON.stringify(dispatch));
					writeFileSync(join(dir, "label.json"), JSON.stringify(none));
					return dir;
				})(),
				SHA: SHA_DISPATCH,
				REPO,
			},
			encoding: "utf8",
		});
		expect(r.stdout).toBe(url(51192495132));
	});

	it.each([
		["not json", "<html>502</html>"],
		["empty", ""],
	])("an answer that is %s", (_n, raw) => {
		expect(decide(raw, none).out).toBe("run=true\n");
		expect(decide(dispatch, raw).out).toBe("run=true\n");
	});

	it("a failed call of gh (either of the two)", () => {
		expect(decide(dispatch, undefined).out).toBe("run=true\n");
		expect(decide(undefined, none).out).toBe("run=true\n");
	});

	it("more runs than one page (a failed run could be on the next one)", () => {
		expect(decide({ total_count: 101, workflow_runs: [D] }, none).out).toBe(
			"run=true\n",
		);
		expect(decide(dispatch, { total_count: 101, workflow_runs: [] }).out).toBe(
			"run=true\n",
		);
	});

	it("never takes text of the answer into the output", () => {
		expect(
			decide(wrap([{ ...D, id: "1001\nrun=false" as unknown as number }]), none)
				.out,
		).toBe("run=true\n");
		expect(
			decide(wrap([{ ...D, id: "1001" as unknown as number }]), none).out,
		).toBe("run=true\n");
	});
});
