import { describe, expect, test } from "vitest";
import {
	JOB_LABEL,
	RESTIC_LABELS,
	resticLabels,
	SERVER_LABEL,
} from "./restic.js";
import { jobRunningOf, sweepResticContainers } from "./sweep.js";

type C = {
	id: string;
	name: string;
	state: string;
	labels: Record<string, string>;
};
const rig = (list: C[]) => {
	const actions: string[] = [];
	return {
		actions,
		docker: {
			containers: async () => list as never,
			containerAction: async (id: string, action: string) => {
				actions.push(`${action} ${id}`);
			},
		},
	};
};
const mine = RESTIC_LABELS[SERVER_LABEL];
const restic = { "dev.neo.backup": "1" };

describe("restic containers that no job and no running neod owns (review 7 N2-m3, review 9 I1)", () => {
	test("a container whose job still runs is never touched, whichever start of neod made it", async () => {
		const r = rig([
			{
				id: "a1",
				name: "neo-restic-running",
				state: "running",
				labels: {
					...restic,
					[JOB_LABEL]: "job-live",
					[SERVER_LABEL]: "of-the-job-unit",
				},
			},
		]);
		const swept = await sweepResticContainers(r.docker as never, {
			jobRunning: (id) => id === "job-live",
		});
		expect(swept).toEqual([]);
		expect(r.actions).toEqual([]);
	});

	test("a container of a job that is gone or ended is stopped (when it runs) and removed", async () => {
		const r = rig([
			{
				id: "b1",
				name: "neo-restic-ended",
				state: "running",
				labels: { ...restic, [JOB_LABEL]: "job-ended", [SERVER_LABEL]: mine },
			},
			{
				id: "b2",
				name: "neo-restic-unknown",
				state: "exited",
				labels: { ...restic, [JOB_LABEL]: "job-unknown" },
			},
		]);
		const swept = await sweepResticContainers(r.docker as never, {
			jobRunning: () => false,
		});
		expect(swept).toEqual(["neo-restic-ended", "neo-restic-unknown"]);
		expect(r.actions).toEqual(["stop b1", "remove b1", "remove b2"]);
	});

	test("a container of neod's own (server-<id>: check, init, forget) goes when it is of an earlier start, and stays when it is of this one", async () => {
		const r = rig([
			{
				id: "c1",
				name: "neo-restic-old",
				state: "running",
				labels: {
					...restic,
					[SERVER_LABEL]: "earlier",
					[JOB_LABEL]: "server-earlier",
				},
			},
			{
				id: "c3",
				name: "neo-restic-now",
				state: "running",
				labels: {
					...restic,
					[SERVER_LABEL]: mine,
					[JOB_LABEL]: `server-${mine}`,
				},
			},
			{ id: "c4", name: "web", state: "running", labels: {} },
			{
				id: "c5",
				name: "other",
				state: "running",
				labels: { [SERVER_LABEL]: "earlier" },
			},
		]);
		const swept = await sweepResticContainers(r.docker as never, {
			jobRunning: () => true,
		});
		expect(swept).toEqual(["neo-restic-old"]);
		expect(r.actions).toEqual(["stop c1", "remove c1"]);
	});

	test("the first start after the upgrade: containers of the old release (no job label) are left alone and named in the log, whoever made them", async () => {
		const r = rig([
			{
				id: "e1",
				name: "neo-restic-oldjob",
				state: "running",
				labels: { ...restic, [SERVER_LABEL]: "a-job-unit-of-the-old-release" },
			},
			{ id: "e2", name: "neo-restic-nolabel", state: "exited", labels: restic },
			{
				id: "e3",
				name: "neo-restic-new-ended",
				state: "exited",
				labels: { ...restic, [JOB_LABEL]: "job-ended" },
			},
		]);
		const logged: string[] = [];
		const swept = await sweepResticContainers(r.docker as never, {
			jobRunning: () => false,
			log: (m) => logged.push(m),
		});
		// only the one of this release whose job is over goes
		expect(swept).toEqual(["neo-restic-new-ended"]);
		expect(r.actions).toEqual(["remove e3"]);
		expect(logged).toHaveLength(2);
		expect(logged[0]).toContain("neo-restic-oldjob");
		expect(logged[1]).toContain("neo-restic-nolabel");
	});

	test("the labels of a container carry the job when there is one, and the id of this start of neod always", () => {
		expect(resticLabels("job-1")).toEqual({
			...RESTIC_LABELS,
			[JOB_LABEL]: "job-1",
		});
		expect(resticLabels()).toEqual({
			...RESTIC_LABELS,
			[JOB_LABEL]: `server-${mine}`,
		});
		expect(mine).toMatch(/^[0-9a-f]{12}$/);
	});
});

describe("a job that survives a restart of neod keeps its containers", () => {
	test("the job service says running for a job whose unit is still there and not for an ended, interrupted or unknown one", async () => {
		const jobs = {
			get: (id: string) =>
				(
					({
						live: { state: "running" },
						done: { state: "succeeded" },
						cut: { state: "interrupted" },
					}) as unknown as Record<string, { state: never }>
				)[id] ?? null,
		};
		const running = jobRunningOf(jobs as never);
		expect(running("live")).toBe(true);
		expect(running("done")).toBe(false);
		expect(running("cut")).toBe(false);
		expect(running("nobody")).toBe(false);
		// the sweep at the start of the new neo process: the container of the live job stays, the one of the cut job goes
		const r = rig([
			{
				id: "d1",
				name: "neo-restic-live",
				state: "running",
				labels: {
					...restic,
					[JOB_LABEL]: "live",
					[SERVER_LABEL]: "the-old-neo",
				},
			},
			{
				id: "d2",
				name: "neo-restic-cut",
				state: "running",
				labels: {
					...restic,
					[JOB_LABEL]: "cut",
					[SERVER_LABEL]: "the-old-neo",
				},
			},
		]);
		expect(
			await sweepResticContainers(r.docker as never, { jobRunning: running }),
		).toEqual(["neo-restic-cut"]);
		expect(r.actions).toEqual(["stop d2", "remove d2"]);
	});
});
