// A job that is cut off leaves files; the next start of a stack job settles them (I4), and settling a revision twice
// changes nothing. Through the real job kinds on the mock host.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { markerPath } from "./apply-journal.js";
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

/** What a job leaves that is cut off after `up` worked: the new files beside the old ones, the marker, one rename done. */
function cutOffAfterTheMarker(row: StackRow): {
	frozen: string;
	override: string;
} {
	const l = h.service.layoutOf(row);
	const frozen =
		'{"services":{"web":{"image":"busybox:1.36","command":"new"}}}';
	const override = "services:\n  web:\n    labels:\n      new: yes\n";
	writeFileSync(l.frozenNext, frozen);
	writeFileSync(l.frozenEnvNext, "");
	writeFileSync(l.overrideNext, override);
	writeFileSync(l.deployedOverrideNext, "shown: new\n");
	writeFileSync(
		markerPath(l),
		JSON.stringify({
			v: 1,
			job: "cut-off",
			deployed: "absent",
			runningCommit: false,
		}),
	);
	// the renames got as far as the override
	renameSync(l.overrideNext, l.override);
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
