// A job that is cut off leaves files; the next start of a stack job settles them (I4), and settling a revision twice
// changes nothing. Through the real job kinds on the mock host.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { commitSet, markerPath } from "./apply-journal.js";
import { settleDeploy } from "./settle.js";
import type { StackRow } from "./store.js";
import {
	inlineInput,
	opId,
	SIMPLE_COMPOSE,
	type StackHarness,
	stackHarness,
	waitFor,
} from "./test-support.js";

let h: StackHarness;
beforeEach(() => {
	h = stackHarness();
});
afterEach(async () => {
	await h.close();
});

async function make(name: string): Promise<StackRow> {
	await h.service.create(inlineInput(name));
	return h.service.store.byName(name) as StackRow;
}

async function over(jobId: string): Promise<void> {
	await h.jobs.ended(jobId);
	await waitFor(
		() => !h.service.busyByName().has(h.jobs.get(jobId)?.target ?? ""),
		"the stack to be idle",
	);
}

async function deploy(name: string) {
	const result = await h.service.deploy({
		name,
		opId: opId(),
		acknowledge: [],
	});
	await over(result.jobId);
	return result;
}

const CUT_ENV = "CUT=1\n";

/**
 * What a job leaves that is cut off after `up` worked: the new files beside the old ones, the marker, and the renames done up
 * to the kill point `at` (by default all of them but the commit).
 */
function cutOffAfterTheMarker(
	row: StackRow,
	at = "renamed:override",
): {
	frozen: string;
	override: string;
} {
	const l = h.service.layoutOf(row);
	const frozen =
		'{"services":{"web":{"image":"busybox:1.36","command":"new"}}}';
	const override = "services:\n  web:\n    labels:\n      new: yes\n";
	writeFileSync(l.frozenNext, frozen);
	writeFileSync(l.frozenEnvNext, CUT_ENV);
	writeFileSync(l.overrideNext, override);
	writeFileSync(l.deployedOverrideNext, "shown: new\n");
	try {
		commitSet(l, "cut-off", (point) => {
			if (point === at) throw new Error("killed");
		});
	} catch {
		// the kill
	}
	expect(existsSync(markerPath(l))).toBe(true);
	return { frozen, override };
}

describe("the start of a job after a cut-off deploy", () => {
	test("an action finishes the renames first, so it runs the new set and not a mix", async () => {
		const row = await make("cut-action");
		await deploy("cut-action");
		const l = h.service.layoutOf(row);
		const next = cutOffAfterTheMarker(row);
		const job = await h.service.action({
			name: "cut-action",
			action: "stop",
			opId: opId(),
		});
		await over(job.jobId);
		expect(h.jobs.get(job.jobId)?.state).toBe("succeeded");
		expect(readFileSync(l.frozen, "utf8")).toBe(next.frozen);
		expect(readFileSync(l.override, "utf8")).toBe(next.override);
		expect(readFileSync(l.deployedOverride, "utf8")).toBe("shown: new\n");
		expect(existsSync(l.deployed)).toBe(false);
		expect(existsSync(markerPath(l))).toBe(false);
		expect(existsSync(l.frozenNext)).toBe(false);
	});

	test("a deploy finishes them too, then deploys over them", async () => {
		const row = await make("cut-deploy");
		await deploy("cut-deploy");
		const l = h.service.layoutOf(row);
		cutOffAfterTheMarker(row);
		const { jobId } = await deploy("cut-deploy");
		expect(h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(h.service.store.revision(row.id, 2)?.result).toBe("succeeded");
		expect(readFileSync(l.frozen, "utf8")).toContain("sleep");
		expect(readFileSync(l.frozen, "utf8")).not.toContain('"new"');
		expect(existsSync(markerPath(l))).toBe(false);
	});

	// I-1: the recovery comes before the plan writes anything. A deploy that fails early would otherwise leave the cut-off job's
	// marker beside a mix of its files and this attempt's.
	for (const where of ["Validate", "Pull"] as const) {
		test(`a deploy that fails at ${where} after a cut-off deploy leaves the cut-off job's new set as a whole`, async () => {
			const row = await make(`cut-then-${where.toLowerCase()}`);
			await deploy(row.name);
			const l = h.service.layoutOf(row);
			// cut off after the marker and the first rename: frozen.json, the override and frozen.env are still to be renamed
			const next = cutOffAfterTheMarker(row, "renamed:deployedOverride");
			expect(existsSync(l.frozenNext)).toBe(true);
			expect(existsSync(l.frozenEnvNext)).toBe(true);
			if (where === "Validate")
				vi.spyOn(h.host.docker.compose, "config").mockRejectedValue(
					new Error("compose is broken"),
				);
			else
				vi.spyOn(h.host.docker.compose, "pull").mockRejectedValue(
					new Error("pull denied"),
				);
			const { jobId } = await deploy(row.name);
			expect(h.jobs.get(jobId)?.state).toBe("failed");
			expect(h.jobs.get(jobId)?.message).toContain(
				where === "Validate" ? "compose is broken" : "pull denied",
			);
			// the new set of the cut-off job, every file of it
			expect(readFileSync(l.frozen, "utf8")).toBe(next.frozen);
			expect(readFileSync(l.override, "utf8")).toBe(next.override);
			expect(readFileSync(l.frozenEnv, "utf8")).toBe(CUT_ENV);
			expect(readFileSync(l.deployedOverride, "utf8")).toBe("shown: new\n");
			expect(existsSync(markerPath(l))).toBe(false);
			// what is beside it now is this attempt's
			expect(readFileSync(l.frozenEnvNext, "utf8")).toBe("");
			if (where === "Pull")
				expect(readFileSync(l.frozenNext, "utf8")).toContain("sleep");
			// and the next action does not promote a mix
			const action = await h.service.action({
				name: row.name,
				action: "stop",
				opId: opId(),
			});
			await over(action.jobId);
			expect(readFileSync(l.frozen, "utf8")).toBe(next.frozen);
			expect(readFileSync(l.override, "utf8")).toBe(next.override);
			expect(readFileSync(l.frozenEnv, "utf8")).toBe(CUT_ENV);
		});
	}

	test("neod rolled back, a deploy failed there, neod updated again: the next action promotes nothing of it", async () => {
		const row = await make("rolled-back");
		await deploy(row.name);
		const l = h.service.layoutOf(row);
		cutOffAfterTheMarker(row, "marker");
		const old = [l.frozen, l.override, l.frozenEnv, l.deployedOverride].map(
			(f) => readFileSync(f, "utf8"),
		);
		// the older neod: its deploy start drops the views, ignores the marker, writes its own files and fails at `up`
		rmSync(l.deployedOverrideNext, { force: true });
		writeFileSync(l.frozenNext, "attempt-of-the-older-neod");
		writeFileSync(l.overrideNext, "override-of-the-older-neod");
		const job = await h.service.action({
			name: "rolled-back",
			action: "stop",
			opId: opId(),
		});
		await over(job.jobId);
		expect(
			[l.frozen, l.override, l.frozenEnv, l.deployedOverride].map((f) =>
				readFileSync(f, "utf8"),
			),
		).toEqual(old);
		expect(existsSync(markerPath(l))).toBe(false);
	});

	test("a marker from a newer neod fails the job and stays", async () => {
		const row = await make("newer");
		await deploy(row.name);
		const l = h.service.layoutOf(row);
		const text = JSON.stringify({ v: 2, job: "later", files: {} });
		writeFileSync(markerPath(l), text);
		const job = await h.service.action({
			name: "newer",
			action: "stop",
			opId: opId(),
		});
		await over(job.jobId);
		expect(h.jobs.get(job.jobId)?.state).toBe("failed");
		expect(h.jobs.get(job.jobId)?.message).toContain("update neod first");
		expect(readFileSync(markerPath(l), "utf8")).toBe(text);
	});

	test("files of a version of neod from before the marker (no marker, a rename half done) are deployed over", async () => {
		const row = await make("legacy");
		await deploy("legacy");
		const l = h.service.layoutOf(row);
		// frozen.json was renamed, the override was not: what a kill in the old seven renames leaves
		writeFileSync(l.frozen, '{"services":{"web":{"image":"busybox:1.36"}}}');
		writeFileSync(l.overrideNext, "services:\n  web: {}\n");
		writeFileSync(l.deployedNext, "stale\n");
		const { jobId } = await deploy("legacy");
		expect(h.jobs.get(jobId)?.state).toBe("succeeded");
		expect(existsSync(l.deployedNext)).toBe(false);
		expect(existsSync(l.overrideNext)).toBe(false);
		expect(readFileSync(l.override, "utf8")).toContain("dev.neo.stack");
		expect(existsSync(join(l.projectDir, "compose.yaml"))).toBe(true);
		expect(readFileSync(l.composeFile, "utf8")).toBe(SIMPLE_COMPOSE);
	});
});

describe("neod starts", () => {
	let errors: unknown[];
	beforeEach(async () => {
		await h.close();
		errors = [];
		h = stackHarness({ onError: (error) => errors.push(error) });
	});

	test("every stack with a marker gets its set finished, before anything reads it; one broken stack does not stop the others; a stack with a job is left alone", async () => {
		const newer = await make("a-newer");
		const cut = await make("b-cut");
		const busy = await make("c-busy");
		const clean = await make("d-clean");
		for (const row of [newer, cut, busy, clean]) await deploy(row.name);
		const cutSet = cutOffAfterTheMarker(cut);
		cutOffAfterTheMarker(busy);
		const text = JSON.stringify({ v: 2, job: "later", files: {} });
		writeFileSync(markerPath(h.service.layoutOf(newer)), text);
		vi.spyOn(h.service, "busyByName").mockReturnValue(
			new Map([["c-busy", { op: "deploy", jobId: "j", since: 0 }]]),
		);
		await h.service.start();
		// the broken one is reported, with the stack's name, and its marker stays
		expect(errors).toHaveLength(1);
		expect(String((errors[0] as Error).message)).toContain("a-newer");
		expect(String((errors[0] as Error).message)).toContain("newer neod");
		expect(readFileSync(markerPath(h.service.layoutOf(newer)), "utf8")).toBe(
			text,
		);
		// the next one was still done
		const lc = h.service.layoutOf(cut);
		expect(readFileSync(lc.frozen, "utf8")).toBe(cutSet.frozen);
		expect(existsSync(markerPath(lc))).toBe(false);
		// the one with a job is the job's
		expect(existsSync(markerPath(h.service.layoutOf(busy)))).toBe(true);
		expect(existsSync(markerPath(h.service.layoutOf(clean)))).toBe(false);
	});
});

describe("settleDeploy", () => {
	const result = {
		images: [{ service: "web", image: "busybox:1.36", digest: null }],
		filesCommit: null,
		filesChanged: null,
		filesNote: null,
		note: null,
		durationMs: 12,
		step: "Verify",
	};
	const plan = {
		risks: [],
		riskKeys: [],
		overrideText: "x: 1\n",
		commit: null,
	};

	async function running(name: string) {
		const row = await make(name);
		h.service.store.insertRevision({
			stackId: row.id,
			rev: 1,
			at: h.now.value,
			trigger: "manual",
			message: "",
			commit: null,
			composeText: SIMPLE_COMPOSE,
			composeSha256: "0".repeat(64),
			envPlain: {},
			secretKeys: [],
			overrideText: null,
			images: [],
			risks: [],
			riskKeys: [],
			lanAccess: false,
			result: "running",
			durationMs: null,
			note: null,
			jobId: "x",
			filesCommit: null,
			filesChanged: null,
			filesNote: null,
		});
		return row;
	}

	test("a second settle of the same revision changes nothing", async () => {
		const row = await running("twice");
		const ref = { stackId: row.id, rev: 1 };
		expect(settleDeploy(h.db, ref, { result, plan }, h.now.value)).toBe(true);
		const after = h.service.store.revision(row.id, 1);
		expect(after).toMatchObject({ result: "succeeded", durationMs: 12 });
		expect(h.service.store.byName("twice")?.deployedRev).toBe(1);
		expect(
			settleDeploy(
				h.db,
				ref,
				{ failed: "late", cancelled: false },
				h.now.value + 5,
			),
		).toBe(false);
		expect(h.service.store.revision(row.id, 1)).toEqual(after);
	});

	test("failed and cancelled settle with the note; a failure keeps the deployed revision", async () => {
		const failed = await running("fails");
		settleDeploy(
			h.db,
			{ stackId: failed.id, rev: 1 },
			{ failed: "boom", cancelled: false },
			h.now.value,
		);
		expect(h.service.store.revision(failed.id, 1)).toMatchObject({
			result: "failed",
			note: "boom",
		});
		const cancelled = await running("stops");
		settleDeploy(
			h.db,
			{ stackId: cancelled.id, rev: 1 },
			{ failed: "cancelled", cancelled: true },
			h.now.value,
		);
		expect(h.service.store.revision(cancelled.id, 1)).toMatchObject({
			result: "cancelled",
		});
		expect(h.service.store.byName("stops")?.deployedRev).toBeNull();
	});

	test("the files the snapshot saved come with the result", async () => {
		const row = await running("files");
		settleDeploy(
			h.db,
			{ stackId: row.id, rev: 1 },
			{
				result: {
					...result,
					filesCommit: "a".repeat(40),
					filesChanged: { entries: [], total: 3 },
				},
				plan: { ...plan, commit: "b".repeat(40) },
			},
			h.now.value,
		);
		expect(h.service.store.revision(row.id, 1)).toMatchObject({
			filesCommit: "a".repeat(40),
			filesChanged: { entries: [], total: 3 },
			filesNote: null,
			commit: "b".repeat(40),
		});
	});
});
