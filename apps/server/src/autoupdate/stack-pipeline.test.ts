import {
	type AutoUpdateOverrides,
	DEFAULT_AUTO_UPDATE,
	type HeldPart,
	NeoError,
	type RunStep,
	resolveSettings,
	type SafetyRef,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { VolumePlaceError } from "../backups/docker/unnamed.js";
import {
	computers,
	type Has,
	NEW,
	NOW,
	OLD,
	OTHER,
	REF,
	runs,
} from "../docker/update-check-test-support.js";
import type { PipelineResult, RunRecorder } from "./service.js";
import {
	createStackPipeline,
	createStackSettle,
	type StackPipelineDeps,
} from "./stack-pipeline.js";
import type { ItemRow, RunRow } from "./store.js";

type Mounts = Awaited<ReturnType<StackPipelineDeps["backups"]["mountsOf"]>>;

const VOLUME_MOUNTS: Mounts = [
	{
		id: "project",
		label: "Project folder",
		backupable: true,
		inSelection: true,
	},
	{ id: "volume:data", label: "data", backupable: true, inSelection: true },
	{ id: "volume:cache", label: "cache", backupable: true, inSelection: false },
];

interface Opts {
	/** The check of an image that was checked before fails (the check after the pull). */
	recheckThrows?: boolean;
	/** The registry check itself (by default: what `updates` lists has one). */
	check?: StackPipelineDeps["images"]["check"];
	overrides?: AutoUpdateOverrides;
	images?: string[];
	updates?: string[];
	deployedRev?: number | null;
	/** The stack is stopped before the run (by the owner). */
	stopped?: boolean;
	git?: boolean;
	mounts?: Mounts;
	ready?: { ok: true } | { ok: false; reason: string };
	jobStates?: Record<string, "succeeded" | "failed" | "cancelled" | "timeout">;
	deployResult?: string;
	watches?: { healthy: boolean; reason: string | null }[];
	prior?: ReturnType<StackPipelineDeps["priorSafety"]>;
	snapshotId?: string | null;
	deployThrows?: Error;
	forgetThrows?: Error;
	/** The signal is aborted while this job is waited for. */
	abortOn?: string;
	/** The local image cannot be pinned (the reason). */
	pinFails?: string;
	restoreLocalThrows?: Error;
	watchThrows?: Error;
	/** Ending the backup job fails. */
	endThrows?: Error;
	/** The compose services that had finished with exit code 0 before the update. */
	oneShots?: string[];
	/** How the rollback's revision ends. */
	rollbackResult?: string;
	/** These volumes have no place to be restored into until the previous revision is deployed. */
	placedAfterRollback?: string[];
	/** A restore of these is refused because something else is going on. */
	busyRestore?: string[];
	/** The refusal such a volume gets until then. */
	refusal?: "NOT_FOUND" | "CONFLICT" | "INVALID";
	/** The previous revision does not give it its place back either. */
	refusedForGood?: boolean;
}

function rig(o: Opts = {}) {
	const calls: string[] = [];
	/** The registry checks and pulls, in order (not in `calls`, which other tests compare whole). */
	const imageEvents: string[] = [];
	const asked: string[][] = [];
	const watchedWith: (string[] | undefined)[] = [];
	const keeps: string[][] = [];
	const logs: string[] = [];
	const steps: {
		name: string;
		state: RunStep["state"];
		detail: string | null;
	}[] = [];
	const held: HeldPart[] = [];
	const safety: SafetyRef[] = [];
	let n = 0;
	let watchIndex = 0;
	const abort = new AbortController();
	const rec: RunRecorder = {
		async step(name, fn) {
			const s = {
				name,
				state: "running" as RunStep["state"],
				detail: null as string | null,
			};
			steps.push(s);
			try {
				const r = await fn({
					detail: (t) => {
						s.detail = t;
					},
					job: () => {},
				});
				s.state = "done";
				return r;
			} catch (e) {
				s.state = "failed";
				s.detail = e instanceof Error ? e.message : String(e);
				throw e;
			}
		},
		skip(name, detail) {
			steps.push({ name, state: "skipped", detail });
		},
		leave(name, detail) {
			steps.push({ name, state: "running", detail });
		},
		log: (l) => logs.push(l),
		held: (p) => held.push(p),
		safety: (r) => {
			if (r) safety.push(r);
		},
	};
	const images = o.images ?? ["nginx:1", "local/mine:latest"];
	const updates = o.updates ?? ["nginx:1"];
	const deps: StackPipelineDeps = {
		stacks: {
			find: async () => ({
				name: "web",
				images,
				git: o.git ?? false,
				deployedRev: o.deployedRev === undefined ? 3 : o.deployedRev,
				stopped: o.stopped ?? false,
			}),
			deployImageUpdate: async () => {
				calls.push("deploy");
				if (o.deployThrows) throw o.deployThrows;
				return { jobId: "jdeploy00001", rev: 4 };
			},
			rollback: async (_name, rev) => {
				calls.push(`rollback ${rev}`);
				return { jobId: "jrollback001", rev: 5 };
			},
			action: async (_name, action) => {
				calls.push(`action ${action}`);
				n += 1;
				return { jobId: `jaction${String(n).padStart(5, "0")}` };
			},
			revision: (_name, rev) => ({
				result: (rev === 5 ? o.rollbackResult : o.deployResult) ?? "succeeded",
			}),
		},
		images: {
			check: async (ref) => {
				const again = imageEvents.includes(`check ${ref}`);
				imageEvents.push(`check ${ref}`);
				if (again && o.recheckThrows) throw new Error("registry unreachable");
				if (o.check) return await o.check(ref);
				return {
					available: updates.includes(ref),
					remoteDigest: "sha256:aaa",
					error: null,
				};
			},
			pull: async (ref) => {
				calls.push(`pull ${ref}`);
				imageEvents.push(`pull ${ref}`);
				return { jobId: "jpull0000001" };
			},
		},
		backups: {
			ready: () => o.ready ?? { ok: true },
			mountsOf: async () => o.mounts ?? VOLUME_MOUNTS,
			backupBeforeUpdate: async (_stack, input) => {
				calls.push(`backup ${input.mounts.join(",")}`);
				return { jobId: "jbackup00001" };
			},
			restore: async (input) => {
				if (
					input.item.kind === "volume" &&
					o.busyRestore?.includes(input.item.name)
				)
					throw new NeoError(
						"CONFLICT",
						"busy: the repository is being checked",
					);
				if (
					input.item.kind === "volume" &&
					o.placedAfterRollback?.includes(input.item.name) &&
					(o.refusedForGood || !calls.includes("rollback 3"))
				)
					throw new VolumePlaceError(
						o.refusal ?? "NOT_FOUND",
						"web has no volume at /data now. Nothing was changed. Restore it as a copy.",
					);
				calls.push(
					`restore ${input.snapshotId} ${input.item.kind === "volume" ? `volume:${input.item.name}` : "projectDir"} ${input.target}`,
				);
				n += 1;
				return { jobId: `jrestore${String(n).padStart(4, "0")}` };
			},
			forgetPreUpdate: async (_stack, keep) => {
				calls.push("forget");
				keeps.push(keep);
				if (o.forgetThrows) throw o.forgetThrows;
				return 1;
			},
		},
		wait: async (jobId) => {
			if (o.abortOn === jobId) abort.abort();
			return o.jobStates?.[jobId] ?? "succeeded";
		},
		endJob: async (jobId) => {
			calls.push(`end ${jobId}`);
			if (o.endThrows) throw o.endThrows;
			return o.jobStates?.[jobId] ?? "succeeded";
		},
		localImages: {
			pin: async (_stack, refs) => {
				calls.push(`pin ${refs.join(",")}`);
				if (o.pinFails) return { ok: false, reason: o.pinFails };
				return {
					ok: true,
					pins: refs.map((ref) => ({
						ref,
						tag: ref.replace(":latest", ":autoupdate-run00000"),
						imageId: "sha256:old",
						from: ref.replace(":latest", ":b3"),
					})),
				};
			},
			restore: async (pins) => {
				calls.push(`restore-local ${pins.map((p) => p.ref).join(",")}`);
				if (o.restoreLocalThrows) throw o.restoreLocalThrows;
			},
			forget: async (pins) => {
				calls.push(`forget-local ${pins.map((p) => p.tag).join(",")}`);
			},
		},
		jobResult: (jobId) =>
			jobId === "jbackup00001"
				? { snapshotId: o.snapshotId === undefined ? "snapnew" : o.snapshotId }
				: null,
		oneShotServices: async () => {
			asked.push([...calls]);
			return o.oneShots ?? [];
		},
		watch: async (_project, _signal, oneShot) => {
			watchedWith.push(oneShot);
			if (o.watchThrows) throw o.watchThrows;
			const next = o.watches?.[watchIndex] ?? { healthy: true, reason: null };
			watchIndex += 1;
			calls.push("watch");
			return next;
		},
		priorSafety: () => o.prior ?? [],
	};
	const pipeline = createStackPipeline(deps);
	const item = {
		id: "item1",
		kind: "stack",
		ref: "st1",
		name: "web",
	} as ItemRow;
	const settings = resolveSettings(
		"stack",
		DEFAULT_AUTO_UPDATE,
		{ mode: "auto", ...o.overrides },
		{ autoSupported: true },
	);
	return {
		calls,
		imageEvents,
		/** The calls made when the one-shot services were read. */
		asked,
		watchedWith,
		keeps,
		steps,
		held,
		safety,
		logs,
		abort,
		run: (): Promise<PipelineResult> =>
			pipeline({
				item,
				settings,
				runId: "run00000-0000-4000-8000-000000000001",
				rec,
				signal: abort.signal,
			}),
	};
}

const stepNames = (r: ReturnType<typeof rig>) =>
	r.steps.map((s) => `${s.name}:${s.state}`);

describe("stack pipeline", () => {
	test("no update gives nothing, with no pull", async () => {
		const r = rig({ updates: [] });
		const out = await r.run();
		expect(out.outcome).toBe("nothing");
		expect(r.calls).toEqual([]);
		expect(stepNames(r)).toEqual(["Check:done"]);
	});

	test("a stack that was never deployed gives nothing", async () => {
		const r = rig({ deployedRev: null });
		expect(await r.run()).toMatchObject({
			outcome: "nothing",
			summary: "Not deployed yet",
		});
		expect(r.calls).toEqual([]);
	});

	test("M-N8: a stack the owner stopped is left stopped: nothing is pulled, stopped or started", async () => {
		const r = rig({ stopped: true });
		expect(await r.run()).toMatchObject({
			outcome: "nothing",
			summary: expect.stringMatching(/stopped/i),
		});
		expect(r.calls).toEqual([]);
	});

	test("a git stack is refused", async () => {
		const r = rig({ git: true });
		expect((await r.run()).outcome).toBe("nothing");
		expect(r.calls).toEqual([]);
	});

	test("a failed pull is failed, and nothing was stopped, backed up or deployed", async () => {
		const r = rig({ jobStates: { jpull0000001: "failed" } });
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(out.hold).toBeUndefined();
		expect(r.calls).toEqual(["pull nginx:1"]);
	});

	test("the stored update status of a pulled image is checked again after the pull, so the lists stop offering what was just installed", async () => {
		const r = rig();
		await r.run();
		expect(r.imageEvents.filter((e) => e.endsWith(" nginx:1"))).toEqual([
			"check nginx:1",
			"pull nginx:1",
			"check nginx:1",
		]);
	});

	test("a check that fails after the pull does not fail the run", async () => {
		const r = rig({ recheckThrows: true });
		expect((await r.run()).outcome).toBe("updated");
	});

	test("a failed pull is not checked again", async () => {
		const r = rig({ jobStates: { jpull0000001: "failed" } });
		await r.run();
		expect(r.imageEvents.filter((e) => e === "check nginx:1")).toHaveLength(1);
	});

	test("a local image is not pulled", async () => {
		const r = rig({ updates: ["local/mine:latest"] });
		await r.run();
		expect(r.calls.filter((c) => c.startsWith("pull"))).toEqual([]);
		expect(r.steps.find((s) => s.name === "Pull")).toMatchObject({
			state: "done",
		});
	});

	test("a newer local build of the image is an update: backup, deploy and watch, with no pull", async () => {
		const r = rig({
			images: ["local/mine:latest"],
			updates: ["local/mine:latest"],
		});
		const out = await r.run();
		expect(out.outcome).toBe("updated");
		expect(r.calls.some((c) => c.startsWith("pull"))).toBe(false);
		expect(r.calls).toContain("deploy");
		expect(r.calls.some((c) => c.startsWith("backup"))).toBe(true);
		expect(r.calls).toContain("watch");
	});

	test("backups that are not set up hold the item without stopping or deploying", async () => {
		const r = rig({ ready: { ok: false, reason: "no target" } });
		const out = await r.run();
		expect(out).toMatchObject({
			outcome: "held",
			hold: "Backups are not set up",
			level: "warn",
		});
		expect(r.held).toEqual([
			{
				what: "Update of web",
				reason: "backup-missing",
				detail: expect.stringContaining("no target"),
			},
		]);
		expect(r.calls).not.toContain("action stop");
		expect(r.calls).not.toContain("deploy");
	});

	test("a failed backup is failed, and the deploy is not called", async () => {
		const r = rig({ jobStates: { jbackup00001: "failed" } });
		const out = await r.run();
		expect(out).toMatchObject({
			outcome: "failed",
			summary: "The backup failed; the stack runs unchanged",
		});
		expect(r.calls).not.toContain("deploy");
		// the job starts the services again itself when it fails; the run makes sure of it (I-A1). The job is over: no end call.
		expect(r.calls.slice(-1)).toEqual(["action start"]);
		expect(r.calls).not.toContain("end jbackup00001");
	});

	test("I-A1: a backup that does not finish in time is ended, and the stack is started again", async () => {
		const r = rig({ jobStates: { jbackup00001: "timeout" } });
		const out = await r.run();
		expect(out).toMatchObject({
			outcome: "failed",
			summary: "The backup did not finish in time",
		});
		expect(r.calls).toEqual([
			"pull nginx:1",
			"backup project,volume:data",
			"end jbackup00001",
			"action start",
		]);
		expect(r.calls).not.toContain("deploy");
	});

	test("I-A1: a run that is cancelled while the backup runs ends the backup job first, then starts the stack", async () => {
		const r = rig({
			abortOn: "jbackup00001",
			jobStates: { jbackup00001: "cancelled" },
		});
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "failed", summary: "Cancelled" });
		expect(r.calls).toEqual([
			"pull nginx:1",
			"backup project,volume:data",
			"end jbackup00001",
			"action start",
		]);
	});

	test("I-A1: a backup job that cannot be ended is logged, and the stack is started all the same", async () => {
		const r = rig({
			jobStates: { jbackup00001: "timeout" },
			endThrows: new Error("the runner is away"),
		});
		await r.run();
		expect(r.logs.some((l) => l.includes("the runner is away"))).toBe(true);
		expect(r.calls.slice(-1)).toEqual(["action start"]);
	});

	test("M-A4: the services that had finished by themselves are read before the backup stops anything, and both watches get them", async () => {
		const r = rig({
			oneShots: ["migrate"],
			watches: [
				{ healthy: false, reason: "web-1 restarted" },
				{ healthy: true, reason: null },
			],
		});
		await r.run();
		expect(r.asked).toHaveLength(1);
		expect(r.asked[0]?.some((c) => c.startsWith("backup"))).toBe(false);
		expect(r.watchedWith).toEqual([["migrate"], ["migrate"]]);
	});

	test("M-A1: a failure of the watch itself (not an unhealthy stack) does not start the stack again: the new version runs", async () => {
		const r = rig({ watchThrows: new Error("docker is away") });
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "failed", summary: "docker is away" });
		expect(r.calls).not.toContain("action start");
		expect(r.steps.map((s) => s.name)).not.toContain("Start the stack again");
	});

	test("a backup that gives no snapshot id starts the stack again and fails", async () => {
		const r = rig({ snapshotId: null });
		const out = await r.run();
		expect(out.outcome).toBe("failed");
		expect(r.calls).toContain("action start");
		expect(r.calls).not.toContain("deploy");
	});

	test("success: Check, Pull, Backup, Deploy and Watch are done, the safety copy is the snapshot, old copies are forgotten", async () => {
		const r = rig({
			prior: [
				{
					runId: "r3",
					outcome: "rolled-back",
					safety: restic("snapR"),
				},
				{ runId: "r2", outcome: "updated", safety: restic("snap2") },
				{ runId: "r1", outcome: "updated", safety: restic("snap1") },
				{ runId: "r0", outcome: "updated", safety: restic("snap0") },
			],
		});
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "updated" });
		expect(stepNames(r)).toEqual([
			"Check:done",
			"Pull:done",
			"Backup:done",
			"Deploy:done",
			"Watch:done",
		]);
		expect(r.safety).toEqual([
			{
				kind: "restic",
				snapshotId: "snapnew",
				items: [{ kind: "projectDir" }, { kind: "volume", name: "data" }],
				notBackedUp: [],
			},
		]);
		expect(r.calls).toEqual([
			"pull nginx:1",
			"backup project,volume:data",
			"deploy",
			"watch",
			"forget",
		]);
		// The last two updated runs (this one and r2) and every run after the older of them (the rolled-back r3) keep their
		// copy; the copies of r1 and r0 go.
		expect(r.keeps[0]?.sort()).toEqual(["snap2", "snapR", "snapnew"]);
	});

	test("a failed forget does not change the outcome", async () => {
		const r = rig({ forgetThrows: new Error("repository is locked") });
		const out = await r.run();
		expect(out.outcome).toBe("updated");
		expect(r.logs.some((l) => l.includes("repository is locked"))).toBe(true);
	});

	test("unhealthy, then a healthy rollback: restore per item, rollback to the previous revision, held", async () => {
		const r = rig({
			watches: [
				{ healthy: false, reason: "web-1 restarted" },
				{ healthy: true, reason: null },
			],
		});
		const out = await r.run();
		expect(out).toMatchObject({
			outcome: "rolled-back",
			level: "warn",
			hold: "Rolled back: web-1 restarted",
		});
		expect(r.calls).toEqual([
			"pull nginx:1",
			"backup project,volume:data",
			"deploy",
			"watch",
			"action stop",
			"restore snapnew projectDir in-place",
			"restore snapnew volume:data in-place",
			"rollback 3",
			"watch",
		]);
		expect(r.calls).not.toContain("forget");
	});

	const RANDOM = "a".repeat(64);
	const UNNAMED: Mounts = [
		{
			id: "volume:unnamed-0123456789abcdef",
			label: "web · /data",
			backupable: true,
			inSelection: true,
			volumes: [RANDOM],
		},
	];

	test("an unnamed volume: the safety copy names the volume of today, the run says its place", async () => {
		const r = rig({
			mounts: UNNAMED,
			watches: [
				{ healthy: false, reason: "web-1 restarted" },
				{ healthy: true, reason: null },
			],
		});
		await r.run();
		expect(r.calls).toContain("backup volume:unnamed-0123456789abcdef");
		expect(r.safety[0]).toMatchObject({
			items: [{ kind: "volume", name: RANDOM }],
		});
		expect(stepNames(r)).toContain(
			"Rollback: restore the volume web · /data:done",
		);
	});

	test("an unnamed volume the app no longer has is named by its place as not backed up", async () => {
		const gone = (inSelection: boolean): Mounts => [
			...VOLUME_MOUNTS,
			{
				id: "volume:unnamed-0123456789abcdef",
				label: "web · /data",
				backupable: false,
				inSelection,
				volumes: [],
			},
		];
		const r = rig({ mounts: gone(true) });
		await r.run();
		expect(r.safety[0]).toMatchObject({ notBackedUp: ["web · /data"] });
		const chosen = rig({
			mounts: VOLUME_MOUNTS,
			overrides: {
				backupMounts: ["volume:data", "volume:unnamed-fedcba9876543210"],
			},
		});
		await chosen.run();
		expect(chosen.safety[0]).toMatchObject({
			notBackedUp: [
				"an unnamed volume the app no longer has",
				"project folder",
			],
		});
	});

	test("a rollback whose new version has no volume at that path restores it after the previous revision is back", async () => {
		const r = rig({
			mounts: [...VOLUME_MOUNTS, ...UNNAMED],
			placedAfterRollback: [RANDOM],
			watches: [
				{ healthy: false, reason: "web-1 restarted" },
				{ healthy: true, reason: null },
			],
		});
		const out = await r.run();
		expect(out.outcome).toBe("rolled-back");
		expect(r.calls.slice(r.calls.indexOf("action stop"))).toEqual([
			"action stop",
			"restore snapnew projectDir in-place",
			"restore snapnew volume:data in-place",
			"rollback 3",
			`restore snapnew volume:${RANDOM} in-place`,
			"watch",
		]);
	});

	test("a volume refused again after the previous revision is deployed is not reported as nothing changed", async () => {
		const r = rig({
			mounts: [...VOLUME_MOUNTS, ...UNNAMED],
			placedAfterRollback: [RANDOM],
			refusedForGood: true,
			watches: [{ healthy: false, reason: "web-1 restarted" }],
		});
		const out = await r.run();
		expect(r.calls).toContain("rollback 3");
		expect(out.hold).toContain(
			"web has no volume at /data now. Restore it as a copy.",
		);
		expect(out.summary).not.toContain("Nothing was changed");
		expect(out.hold).not.toContain("Nothing was changed");
	});

	test.each([
		[
			"before the previous revision is deployed",
			{ busyRestore: [RANDOM] },
			"The rollback did not work, the app is stopped: busy",
		],
		[
			"after the previous revision is deployed",
			{ placedAfterRollback: [RANDOM], refusedForGood: true },
			"The rollback did not work, the previous version is deployed without all of its data: web has no volume",
		],
		[
			"to deploy the previous revision",
			{ jobStates: { jrollback001: "failed" as const } },
			"The rollback did not work, the previous version is not deployed: The rollback deploy failed",
		],
		// a job that ran out of time, or whose run was cancelled, may still end well
		[
			"because the deploy takes too long",
			{ jobStates: { jrollback001: "timeout" as const } },
			"The rollback did not work, the previous version may not be deployed: The rollback deploy did not finish in time",
		],
		[
			"because the run is cancelled during the deploy",
			{ jobStates: { jrollback001: "cancelled" as const } },
			"The rollback did not work, the previous version may not be deployed: Cancelled",
		],
		[
			"to deploy it with data still to restore",
			{
				placedAfterRollback: [RANDOM],
				jobStates: { jrollback001: "failed" as const },
			},
			"The rollback did not work, the previous version is not deployed and not all of its data is restored: The rollback deploy failed",
		],
		[
			"to start it for want of an approval",
			{ placedAfterRollback: [RANDOM], rollbackResult: "needs-approval" },
			"The rollback did not work, the app is stopped and not all of its data is restored: it waits for your approval",
		],
		[
			"to move the local build's tag back",
			{
				images: ["local/mine:latest"],
				updates: ["local/mine:latest"],
				restoreLocalThrows: new Error("no such image"),
			},
			"The rollback did not work, the app is stopped: no such image",
		],
	])(
		"a rollback that fails %s says where the app was left",
		async (_when, fails, hold) => {
			const r = rig({
				mounts: [...VOLUME_MOUNTS, ...UNNAMED],
				watches: [{ healthy: false, reason: "web-1 restarted" }],
				...fails,
			});
			const out = await r.run();
			expect(out.hold).toContain(hold);
			expect(out.summary).toContain(
				hold.replace("The rollback", "the rollback"),
			);
		},
	);

	test.each(["CONFLICT", "INVALID"] as const)(
		"a plan refused with %s waits the same way: the rollback does not stop half way",
		async (refusal) => {
			const r = rig({
				mounts: [...VOLUME_MOUNTS, ...UNNAMED],
				placedAfterRollback: [RANDOM],
				refusal,
				watches: [
					{ healthy: false, reason: "web-1 restarted" },
					{ healthy: true, reason: null },
				],
			});
			const out = await r.run();
			expect(out.outcome).toBe("rolled-back");
			expect(r.calls).toContain("rollback 3");
		},
	);

	test("a refusal that is not about the volume (busy) is not put off: the previous revision is not deployed on top of it", async () => {
		const r = rig({
			mounts: [...VOLUME_MOUNTS, ...UNNAMED],
			busyRestore: [RANDOM],
			watches: [{ healthy: false, reason: "web-1 restarted" }],
		});
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "failed", level: "error" });
		expect(out.hold).toContain("the repository is being checked");
		expect(r.calls).not.toContain("rollback 3");
	});

	test("a list of its own that leaves a volume of the stack's backups out says so, by the place for an unnamed one", async () => {
		const r = rig({
			mounts: [...VOLUME_MOUNTS, ...UNNAMED],
			overrides: { backupMounts: ["project"] },
		});
		await r.run();
		expect(r.safety[0]).toMatchObject({
			notBackedUp: ["volume data", "web · /data"],
		});
	});

	test("a rollback that waits for the owner's approval did not roll back", async () => {
		const r = rig({
			watches: [{ healthy: false, reason: "web-1 restarted" }],
			rollbackResult: "needs-approval",
		});
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "failed", level: "error" });
		expect(out.hold).toContain("waits for your approval");
		expect(r.calls.filter((c) => c === "watch")).toHaveLength(1);
	});

	test("a rollback that is unhealthy is failed with level error", async () => {
		const r = rig({
			watches: [
				{ healthy: false, reason: "web-1 restarted" },
				{ healthy: false, reason: "web-1 is exited" },
			],
		});
		const out = await r.run();
		expect(out).toMatchObject({
			outcome: "failed",
			level: "error",
			hold: "The rollback did not work: web-1 is exited",
		});
	});

	test("a restore that fails is a failed rollback", async () => {
		const r = rig({
			watches: [{ healthy: false, reason: "web-1 restarted" }],
			jobStates: { jrestore0002: "failed" },
		});
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "failed", level: "error" });
		expect(out.hold).toContain("The rollback did not work");
		expect(r.calls).not.toContain("rollback 3");
	});

	test("a deploy job that fails goes to the rollback", async () => {
		const r = rig({ jobStates: { jdeploy00001: "failed" } });
		const out = await r.run();
		expect(out.outcome).toBe("rolled-back");
		expect(out.hold).toContain("The deploy failed");
		expect(r.calls).toContain("rollback 3");
	});

	test("a deploy that needs approval starts the stack again and holds the item", async () => {
		const r = rig({ deployResult: "needs-approval" });
		const out = await r.run();
		expect(out).toMatchObject({
			outcome: "held",
			hold: "This update needs your approval (new risk)",
			level: "warn",
		});
		expect(r.held[0]).toMatchObject({ reason: "approval" });
		expect(r.calls).toEqual([
			"pull nginx:1",
			"backup project,volume:data",
			"deploy",
			"action start",
		]);
	});

	test("a deploy that cannot start starts the stack again and fails", async () => {
		const r = rig({ deployThrows: new Error("busy") });
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "failed", summary: "busy" });
		expect(r.calls).toContain("action start");
		expect(r.calls).not.toContain("rollback 3");
	});

	test("with the backup off: no backup, no safety copy, and a rollback without a restore", async () => {
		const r = rig({
			overrides: { backupEnabled: false },
			watches: [
				{ healthy: false, reason: "web-1 restarted" },
				{ healthy: true, reason: null },
			],
		});
		const out = await r.run();
		expect(out.outcome).toBe("rolled-back");
		expect(r.safety).toEqual([]);
		expect(r.calls.some((c) => c.startsWith("backup"))).toBe(false);
		expect(r.calls.some((c) => c.startsWith("restore"))).toBe(false);
		expect(r.steps.find((s) => s.name === "Backup")).toMatchObject({
			state: "skipped",
			detail: "Backup is off for this item",
		});
	});

	test("the selection resolves to the selected mounts, and a bind outside the project is not backed up", async () => {
		const r = rig({
			mounts: [
				...VOLUME_MOUNTS,
				{
					id: "bind:/srv/media",
					label: "/srv/media",
					backupable: false,
					inSelection: false,
				},
			],
		});
		await r.run();
		expect(r.calls).toContain("backup project,volume:data");
		expect(r.safety[0]).toMatchObject({
			kind: "restic",
			notBackedUp: ["/srv/media"],
		});
	});

	test("M-A2: a volume in the stack's own selection that cannot be backed up (NFS) is named in notBackedUp, not dropped silently", async () => {
		const r = rig({
			mounts: [
				...VOLUME_MOUNTS,
				{
					id: "volume:media",
					label: "media",
					backupable: false,
					inSelection: true,
				},
			],
		});
		await r.run();
		expect(r.calls).toContain("backup project,volume:data");
		expect(r.safety[0]).toMatchObject({ notBackedUp: ["volume media"] });
	});

	test("an explicit list backs up exactly those mounts, and one that cannot be backed up is not backed up", async () => {
		const r = rig({
			overrides: { backupMounts: ["volume:cache", "volume:gone"] },
		});
		await r.run();
		expect(r.calls).toContain("backup volume:cache");
		expect(r.safety[0]).toMatchObject({
			items: [{ kind: "volume", name: "cache" }],
			// what is in the stack's backups and not in this list is named too
			notBackedUp: ["volume gone", "project folder", "volume data"],
		});
	});

	test("nothing selected: the backup is skipped and nothing is stopped", async () => {
		const r = rig({ mounts: [] });
		const out = await r.run();
		expect(out.outcome).toBe("updated");
		expect(r.steps.find((s) => s.name === "Backup")).toMatchObject({
			state: "skipped",
		});
		expect(r.calls).not.toContain("action stop");
		expect(r.safety).toEqual([]);
	});

	test("cancelled after the backup: the stack starts again, then failed Cancelled", async () => {
		// the abort comes while the backup job is waited for; the backup itself finished
		const r = rig({ abortOn: "jbackup00001" });
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "failed", summary: "Cancelled" });
		// the backup job has ended: it is not cancelled again, the stack starts
		expect(r.calls).toEqual([
			"pull nginx:1",
			"backup project,volume:data",
			"action start",
		]);
	});

	test("I-N1: cancelled while the deploy runs: the stack starts again after the deploy, no rollback, failed Cancelled", async () => {
		const r = rig({
			abortOn: "jdeploy00001",
			jobStates: { jdeploy00001: "cancelled" },
		});
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "failed", summary: "Cancelled" });
		expect(r.calls.slice(-1)).toEqual(["action start"]);
		expect(r.calls).not.toContain("action stop");
	});

	test("I-A2: a local image that is updated is pinned before anything is stopped; a success drops the pin", async () => {
		const r = rig({
			images: ["local/mine:latest"],
			updates: ["local/mine:latest"],
		});
		const out = await r.run();
		expect(out.outcome).toBe("updated");
		expect(r.calls[0]).toBe("pin local/mine:latest");
		expect(r.calls.indexOf("pin local/mine:latest")).toBeLessThan(
			r.calls.indexOf("backup project,volume:data"),
		);
		expect(r.calls.at(-1)).toBe("forget-local local/mine:autoupdate-run00000");
	});

	test("I-A2: a registry image is not pinned", async () => {
		const r = rig();
		await r.run();
		expect(r.calls.some((c) => c.startsWith("pin"))).toBe(false);
	});

	test("I-A2: a local image that cannot be pinned is not updated by the run: held for the owner, nothing is pulled, stopped or deployed", async () => {
		const r = rig({
			images: ["local/mine:latest"],
			updates: ["local/mine:latest"],
			pinFails: "the build that runs now has no tag of its own",
		});
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "held", level: "warn" });
		expect(out.hold).toMatch(/cannot go back/i);
		expect(r.held).toEqual([
			{
				what: "Update of web",
				reason: "other",
				detail: expect.stringContaining("no tag of its own"),
			},
		]);
		expect(r.calls).toEqual(["pin local/mine:latest"]);
	});

	test("I-A2: the rollback of a local image moves its tag back to the pinned build before the previous revision is deployed", async () => {
		const r = rig({
			images: ["local/mine:latest"],
			updates: ["local/mine:latest"],
			watches: [
				{ healthy: false, reason: "web-1 restarted" },
				{ healthy: true, reason: null },
			],
		});
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "rolled-back" });
		const c = r.calls;
		expect(c.indexOf("restore-local local/mine:latest")).toBeGreaterThan(
			c.indexOf("action stop"),
		);
		expect(c.indexOf("restore-local local/mine:latest")).toBeLessThan(
			c.indexOf("rollback 3"),
		);
		// the pin has done its work once the tag is back: it is dropped (a failed rollback keeps it)
		expect(c.at(-1)).toBe("forget-local local/mine:autoupdate-run00000");
		expect(out.summary).toMatch(/previous build/i);
	});

	test("M-N3: the tag is moved back once more right before the rollback deploy (a build the owner started meanwhile may have moved it), and the summary says the image project still lists the newer build", async () => {
		const r = rig({
			images: ["local/mine:latest"],
			updates: ["local/mine:latest"],
			watches: [
				{ healthy: false, reason: "web-1 restarted" },
				{ healthy: true, reason: null },
			],
		});
		const out = await r.run();
		const c = r.calls;
		const restores = c
			.map((x, i) => (x === "restore-local local/mine:latest" ? i : -1))
			.filter((i) => i >= 0);
		expect(restores).toHaveLength(2);
		expect(restores[1]).toBe(c.indexOf("rollback 3") - 1);
		expect(out.summary).toMatch(/image project still lists the newer build/i);
	});

	test("I-A2: a tag that cannot be moved back is a failed rollback, and the previous revision is not deployed", async () => {
		const r = rig({
			images: ["local/mine:latest"],
			updates: ["local/mine:latest"],
			watches: [{ healthy: false, reason: "web-1 restarted" }],
			restoreLocalThrows: new Error("docker is away"),
		});
		const out = await r.run();
		expect(out).toMatchObject({ outcome: "failed", level: "error" });
		expect(out.hold).toContain("The rollback did not work");
		expect(r.calls).not.toContain("rollback 3");
		expect(r.calls.some((x) => x.startsWith("forget-local"))).toBe(false);
	});

	test("I-A2: a rollback of a stack without a local image does not touch tags", async () => {
		const r = rig({
			watches: [
				{ healthy: false, reason: "web-1 restarted" },
				{ healthy: true, reason: null },
			],
		});
		await r.run();
		expect(r.calls.some((x) => x.includes("local"))).toBe(false);
	});

	test("cancelled during the watch: the stack keeps the new version, no rollback", async () => {
		const r = rig({ watches: [{ healthy: false, reason: "Cancelled" }] });
		const out = await r.run();
		expect(out.outcome).toBe("failed");
		expect(out.summary).toContain("Cancelled");
		expect(r.calls).not.toContain("action stop");
		expect(r.calls).not.toContain("rollback 3");
	});
});

describe("settleOpenRun of a stack (neod stopped during the update, I-A1)", () => {
	const step = (
		name: string,
		state: RunStep["state"],
		jobId: string | null = null,
	): RunStep => ({
		name,
		state,
		startedAt: 1,
		endedAt: null,
		detail: null,
		jobId,
	});
	const rowWith = (steps: RunStep[]) =>
		({ id: "r1", itemId: "item1", steps, held: [] }) as unknown as RunRow;

	function settle(o: { endThrows?: Error; startThrows?: Error } = {}) {
		const calls: string[] = [];
		const errors: string[] = [];
		const pending: Promise<void>[] = [];
		const fn = createStackSettle({
			stackName: (itemId) => (itemId === "item1" ? "web" : null),
			endJob: async (jobId) => {
				calls.push(`end ${jobId}`);
				if (o.endThrows) throw o.endThrows;
				return "cancelled";
			},
			start: async (name) => {
				calls.push(`start ${name}`);
				if (o.startThrows) throw o.startThrows;
			},
			defer: (work) => {
				pending.push(work);
			},
			onError: (what) => errors.push(what),
		});
		return {
			fn,
			calls,
			errors,
			done: () => Promise.all(pending),
		};
	}

	test("a backup that was running: its job is ended, then the stack is started, and the run says so", async () => {
		const t = settle();
		const out = await t.fn(
			rowWith([
				step("Check", "done"),
				step("Pull", "done"),
				step("Backup", "running", "jbackup00001"),
			]),
		);
		expect(out).toMatchObject({ outcome: "failed", level: "warn" });
		expect(out?.summary).toMatch(/neod restarted/);
		expect(out?.summary).toMatch(/started again/);
		await t.done();
		expect(t.calls).toEqual(["end jbackup00001", "start web"]);
	});

	test("a backup that was done and a deploy that never finished: the stack is started", async () => {
		for (const deploy of [null, step("Deploy", "running", "jdeploy00001")]) {
			const t = settle();
			await t.fn(
				rowWith([
					step("Backup", "done", "jbackup00001"),
					...(deploy ? [deploy] : []),
				]),
			);
			await t.done();
			expect(t.calls).toEqual(["end jbackup00001", "start web"]);
		}
	});

	test("a deploy that was done: the stack runs the new version, nothing is touched (the default settles the run)", async () => {
		const t = settle();
		expect(
			await t.fn(
				rowWith([
					step("Backup", "done", "jbackup00001"),
					step("Deploy", "done"),
					step("Watch", "running"),
				]),
			),
		).toBeNull();
		await t.done();
		expect(t.calls).toEqual([]);
	});

	test("a run that never reached the backup, or skipped it, leaves the stack alone", async () => {
		const t = settle();
		expect(
			await t.fn(rowWith([step("Check", "done"), step("Pull", "running")])),
		).toBeNull();
		expect(
			await t.fn(rowWith([step("Backup", "skipped"), step("Deploy", "done")])),
		).toBeNull();
		expect(t.calls).toEqual([]);
	});

	test("M-N9: neod stopped during a rollback: the stack stays stopped (a start would run what the failed deploy left on the restored data) and the owner is told to look", async () => {
		const t = settle();
		const out = await t.fn(
			rowWith([
				step("Backup", "done", "jbackup00001"),
				step("Deploy", "failed", "jdeploy00001"),
				step("Rollback: stop", "done"),
				step("Rollback: restore the volume data", "running", "jrestore0001"),
			]),
		);
		await t.done();
		expect(t.calls).toEqual([]);
		expect(out).toMatchObject({ outcome: "failed", level: "error" });
		expect(out?.summary).toMatch(/rolled back|rollback/i);
		expect(out?.summary).toMatch(/left stopped/i);
		expect(out?.hold).toMatch(/rollback/i);
	});

	test("M-R2: neod stopped during a rollback after a failed watch (the deploy is done) or in a run whose backup was skipped: the stack stays stopped and the owner is told to look", async () => {
		for (const steps of [
			[
				step("Backup", "done", "jbackup00001"),
				step("Deploy", "done", "jdeploy00001"),
				step("Watch", "failed"),
				step("Rollback: stop", "done"),
				step("Rollback: restore the volume data", "running", "jrestore0001"),
			],
			[
				step("Backup", "skipped"),
				step("Deploy", "done", "jdeploy00001"),
				step("Watch", "failed"),
				step("Rollback: restore the volume data", "running", "jrestore0001"),
			],
		]) {
			const t = settle();
			const out = await t.fn(rowWith(steps));
			await t.done();
			expect(t.calls).toEqual([]);
			expect(out).toMatchObject({ outcome: "failed", level: "error" });
			expect(out?.summary).toMatch(/left stopped/i);
			expect(out?.hold).toMatch(/rollback/i);
		}
	});

	test("a job that cannot be ended is reported, and the stack is started all the same", async () => {
		const t = settle({ endThrows: new Error("the runner is away") });
		await t.fn(rowWith([step("Backup", "running", "jbackup00001")]));
		await t.done();
		expect(t.calls).toEqual(["end jbackup00001", "start web"]);
		expect(t.errors.join(" ")).toMatch(/backup job/);
	});

	test("a stack that does not start is reported to the owner's log, not thrown", async () => {
		const t = settle({ startThrows: new Error("compose failed") });
		await t.fn(rowWith([step("Backup", "done", "jbackup00001")]));
		await expect(t.done()).resolves.toBeDefined();
		expect(t.errors.join(" ")).toMatch(/start/);
	});

	test("a backup step without a job (neod stopped right after the job was asked for) still starts the stack", async () => {
		const t = settle();
		await t.fn(rowWith([step("Backup", "running")]));
		await t.done();
		expect(t.calls).toEqual(["start web"]);
	});
});

function restic(snapshotId: string): SafetyRef {
	return { kind: "restic", snapshotId, items: [], notBackedUp: [] };
}

// The real update check, with an app of the same image on another computer: only what is here decides.
describe("stack pipeline with a second computer", () => {
	async function run(here: Has[], there: Has[]) {
		const two = computers(here, there);
		// what the background check stored before the run
		await two.updates.checkAll();
		const r = rig({
			images: [REF],
			check: (ref) => two.updates.check(ref),
		});
		const out = await r.run();
		two.close();
		return { out, calls: r.calls };
	}

	test.each([
		["is behind", [runs(OLD)]],
		["runs another tag of the repository", [runs(NOW[OTHER] as string, OTHER)]],
		["keeps an older copy", [runs(NEW), { digest: OLD }]],
	])(
		"an app that is current here is not touched when the other computer %s",
		async (_what, there) => {
			const { out, calls } = await run([runs(NEW)], there);
			expect(out).toMatchObject({ outcome: "nothing", summary: "No update" });
			expect(calls).toEqual([]);
		},
	);

	test("an app that is behind here is updated, whatever the other computer has", async () => {
		const { calls } = await run([runs(OLD)], [runs(NEW)]);
		expect(calls).toContain(`pull ${REF}`);
		expect(calls).toContain("deploy");
	});
});
