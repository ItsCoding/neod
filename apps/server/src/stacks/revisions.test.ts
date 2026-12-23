import type { DeployResult, JobView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { writeDockerRetention } from "../settings/docker-retention.js";
import {
	finishRevision,
	imageRepo,
	pinsNamedBy,
	pinsOf,
	settleRunningRevisions,
} from "./revisions.js";
import { type RevisionRow, type StackRow, StackStore } from "./store.js";

let db: Db;
let store: StackStore;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	store = new StackStore(db);
});
afterEach(() => db.$client.close());

const stack = (id = "aaaaaaaaaaaa", name = "demo"): StackRow => {
	const row: StackRow = {
		id,
		name,
		source: { kind: "inline" },
		tags: [],
		description: "",
		autoDeploy: { mode: "manual", pollMinutes: 5 },
		restartPolicy: "compose",
		hooks: { pre: "", post: "" },
		limits: {},
		lanAccess: false,
		composeDraft: "services: {}",
		draftSha256: null,
		deployedRev: null,
		approval: null,
		direct: null,
		createdAt: 1,
		updatedAt: 1,
	};
	store.insert(row);
	return row;
};

const revision = (
	row: StackRow,
	rev: number,
	over: Partial<RevisionRow> = {},
): RevisionRow => {
	const r: RevisionRow = {
		stackId: row.id,
		rev,
		at: 1000 + rev,
		trigger: "manual",
		message: "",
		commit: null,
		composeText: "services: {}",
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
		jobId: null,
		filesCommit: null,
		filesChanged: null,
		filesNote: null,
		...over,
	};
	store.insertRevision(r);
	return r;
};

const job = (
	state: JobView["state"],
	result: JobView["result"] = null,
	message = "",
): JobView =>
	({ id: "jjjjjjjjjjjj", state, result, message }) as unknown as JobView;

describe("finishRevision", () => {
	test("a succeeded revision becomes the deployed one, clears the approval and keeps its digests", () => {
		const row = stack();
		store.update(
			row.id,
			{
				approval: {
					commit: null,
					risks: ["privileged"],
					details: [],
					token: "",
					at: 1,
				},
			},
			2,
		);
		revision(row, 1);
		const images = [
			{ service: "web", image: "busybox:1", digest: "sha256:ab" },
		];
		expect(
			finishRevision(
				store,
				row,
				1,
				{ result: "succeeded", images, risks: [] },
				5000,
			),
		).toBe(true);
		expect(store.revision(row.id, 1)).toMatchObject({
			result: "succeeded",
			images,
			durationMs: 5000 - 1001,
		});
		expect(store.byId(row.id)).toMatchObject({
			deployedRev: 1,
			approval: null,
		});
	});

	test("the second writer changes nothing: a settled revision keeps its result", () => {
		const row = stack();
		revision(row, 1);
		expect(finishRevision(store, row, 1, { result: "succeeded" }, 5000)).toBe(
			true,
		);
		expect(
			finishRevision(store, row, 1, { result: "failed", note: "late" }, 6000),
		).toBe(false);
		expect(store.revision(row.id, 1)).toMatchObject({
			result: "succeeded",
			note: null,
		});
	});

	test("a failed or needs-approval revision keeps the deployed revision", () => {
		const row = stack();
		revision(row, 1);
		finishRevision(store, row, 1, { result: "succeeded" }, 2000);
		revision(row, 2);
		finishRevision(store, row, 2, { result: "failed", note: "boom" }, 3000);
		revision(row, 3);
		finishRevision(store, row, 3, { result: "needs-approval" }, 3000);
		expect(store.byId(row.id)?.deployedRev).toBe(1);
	});

	test("pruning keeps the newest 20 and the deployed revision", () => {
		const row = stack();
		revision(row, 1);
		finishRevision(store, row, 1, { result: "succeeded" }, 2000);
		for (let rev = 2; rev <= 25; rev++) {
			revision(row, rev);
			finishRevision(store, row, rev, { result: "failed" }, 3000);
		}
		// rev 1 is still the deployed one; the next success moves the deployment and prunes around it
		const kept = store.revisions(row.id, 100).map((r) => r.rev);
		expect(kept).toContain(1);
		expect(kept).toHaveLength(21);
		expect(kept).not.toContain(2);
		revision(row, 26);
		finishRevision(store, row, 26, { result: "succeeded" }, 4000);
		expect(store.byId(row.id)?.deployedRev).toBe(26);
		expect(store.revisions(row.id, 100).map((r) => r.rev)).not.toContain(1);
	});

	test("pruning keeps the revisions count stored in Settings > Docker", () => {
		writeDockerRetention(
			db,
			{ deployCount: 50, deployDays: 90, revisionsKept: 5 },
			1,
		);
		const row = stack();
		revision(row, 1);
		finishRevision(store, row, 1, { result: "succeeded" }, 2000);
		for (let rev = 2; rev <= 25; rev++) {
			revision(row, rev);
			finishRevision(store, row, rev, { result: "failed" }, 3000);
		}
		const kept = store
			.revisions(row.id, 100)
			.map((r) => r.rev)
			.sort((a, b) => a - b);
		expect(kept).toEqual([1, 21, 22, 23, 24, 25]);
	});
});

describe("the stored retention", () => {
	test("the store answers the defaults until a value is saved, then the saved one", () => {
		expect(store.retention()).toEqual({
			deployCount: 50,
			deployDays: 90,
			revisionsKept: 20,
		});
		writeDockerRetention(
			db,
			{ deployCount: 12, deployDays: 33, revisionsKept: 7 },
			1,
		);
		expect(store.retention()).toEqual({
			deployCount: 12,
			deployDays: 33,
			revisionsKept: 7,
		});
	});
});

describe("settleRunningRevisions", () => {
	const settle = (jobs: Record<string, JobView>, only?: { stackId: string }) =>
		settleRunningRevisions(
			store,
			{ get: (id) => jobs[id] ?? null },
			9000,
			only,
		);

	test("a job that succeeded settles its revision from the job's result", () => {
		const row = stack();
		revision(row, 1, { jobId: "j1" });
		const changed = settle({
			j1: job("succeeded", {
				result: "succeeded",
				images: [{ service: "web", image: "x", digest: null }],
				risks: ["privileged"],
				overrideText: "# generated",
				note: "post hook failed",
				durationMs: 1234,
			}),
		});
		expect(changed).toEqual([{ stack: row, rev: 1, result: "succeeded" }]);
		expect(store.revision(row.id, 1)).toMatchObject({
			result: "succeeded",
			risks: ["privileged"],
			overrideText: "# generated",
			note: "post hook failed",
			durationMs: 1234,
		});
		expect(store.byId(row.id)?.deployedRev).toBe(1);
	});

	test.each<[JobView["state"], DeployResult]>([
		["failed", "failed"],
		["cancelled", "cancelled"],
		["interrupted", "interrupted"],
	])(
		"a %s job ends the revision as %s and keeps the old deployment",
		(state, result) => {
			const row = stack();
			revision(row, 1, { jobId: "j1" });
			settle({ j1: job(state, null, "it went wrong") });
			expect(store.revision(row.id, 1)).toMatchObject({
				result,
				note: "it went wrong",
			});
			expect(store.byId(row.id)?.deployedRev).toBeNull();
		},
	);

	test("a job that is still going is left alone", () => {
		const row = stack();
		revision(row, 1, { jobId: "j1" });
		expect(settle({ j1: job("running") })).toEqual([]);
		expect(settle({ j1: job("queued") })).toEqual([]);
		expect(store.revision(row.id, 1)?.result).toBe("running");
	});

	test("a revision without a job, or whose job is gone, is interrupted", () => {
		const row = stack();
		revision(row, 1);
		revision(row, 2, { jobId: "gone" });
		settle({});
		expect(store.revision(row.id, 1)?.result).toBe("interrupted");
		expect(store.revision(row.id, 2)?.result).toBe("interrupted");
	});

	test("it can be limited to one stack", () => {
		const a = stack("aaaaaaaaaaaa", "one");
		const b = stack("bbbbbbbbbbbb", "two");
		revision(a, 1);
		revision(b, 1);
		settle({}, { stackId: a.id });
		expect(store.revision(a.id, 1)?.result).toBe("interrupted");
		expect(store.revision(b.id, 1)?.result).toBe("running");
	});
});

describe("pins", () => {
	test("imageRepo drops the tag and the digest, not a registry port", () => {
		expect(imageRepo("nginx:1.27")).toBe("nginx");
		expect(imageRepo("nginx")).toBe("nginx");
		expect(imageRepo("ghcr.io/o/app:v1")).toBe("ghcr.io/o/app");
		expect(imageRepo("localhost:5000/neo-test/web:a")).toBe(
			"localhost:5000/neo-test/web",
		);
		expect(imageRepo("localhost:5000/web")).toBe("localhost:5000/web");
		expect(imageRepo(`busybox@sha256:${"a".repeat(64)}`)).toBe("busybox");
	});

	test("pinsOf pins the services that have a digest and skips the others", () => {
		const digest = `sha256:${"b".repeat(64)}`;
		expect(
			pinsOf([
				{ service: "web", image: "nginx:1.27", digest },
				{ service: "built", image: "local-build", digest: null },
				{ service: "odd", image: "x", digest: "sha256:short" },
			]),
		).toEqual({ web: `nginx@${digest}` });
	});

	test("what another box reported pins only the image the compose file names", () => {
		const d = `@sha256:${"c".repeat(64)}`;
		const services = {
			web: { image: "nginx:1.27" },
			hub: { image: "docker.io/library/redis" },
			own: { image: "ghcr.io/o/app:v1" },
			swapped: { image: "ghcr.io/o/app:v1" },
			cut: { image: "team/secrets:latest" },
			built: {},
		};
		expect(
			pinsNamedBy(
				{
					// a tag that a redaction took out changes nothing about the repository
					web: `nginx${d}`,
					hub: `redis${d}`,
					own: `ghcr.io/o/app${d}`,
					swapped: `registry.example.com/other${d}`,
					cut: `team/[redacted]${d}`,
					built: `x${d}`,
					gone: `x${d}`,
				},
				services,
			),
		).toEqual({
			web: `nginx${d}`,
			hub: `redis${d}`,
			own: `ghcr.io/o/app${d}`,
		});
	});
});
