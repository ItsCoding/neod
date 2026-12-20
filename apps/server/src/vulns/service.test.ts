import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import type { Machine } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { defineJob, JobService } from "../jobs/service.js";
import { createVmStore } from "../maintenance/vm-store.js";
import { createVulns, type Vulns } from "./service.js";
import { DAY_MS } from "./store.js";
import { type FakeTrivy, makeFakeTrivy } from "./test-support.js";

const NOW = Date.parse("2026-11-22T10:00:00Z");
const VM_ID = "11111111-1111-4111-8111-111111111111";
const STATUS = Buffer.from("Package: bash\nStatus: install ok installed\n");

let dir: string;
let fake: FakeTrivy;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-vulns-service-"));
	fake = makeFakeTrivy(join(dir, "bin"));
	fake.setVersion(NOW - DAY_MS);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const until = async (cond: () => boolean, ms = 3000) => {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((r) => setTimeout(r, 10));
	}
};

function setup(
	opts: { docker?: boolean; needsLogin?: boolean; now?: () => number } = {},
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const jobs = new JobService({
		db,
		root: join(dir, "jobs"),
		clock: opts.now ?? (() => NOW),
		mode: "in-process",
		host: createHost({ NEO_HOST: "mock" }),
	});
	// stand-ins for the kinds whose end triggers a scan
	for (const kind of ["maintenance.vm.upgrade", "image.update"] as const) {
		jobs.register(
			defineJob({
				kind,
				params: z.object({}).passthrough(),
				steps: () => ["x"],
				target: () => null,
				run: async (ctx) => {
					if ((ctx.params as { fail?: boolean }).fail) throw new Error("no");
				},
			}) as never,
		);
	}
	const vmStore = createVmStore(db);
	vmStore.put({
		machineId: VM_ID,
		collectedAt: 1,
		dataAt: 1,
		status: "ok",
		reason: null,
		osRelease: { ID: "debian", VERSION_ID: "13" },
		listsAgeMs: 0,
		updates: [],
		rebootRequired: false,
		dpkgStatus: STATUS,
	});
	const hostRoot = join(dir, "hostroot");
	mkdirSync(join(hostRoot, "etc"), { recursive: true });
	mkdirSync(join(hostRoot, "var/lib/dpkg"), { recursive: true });
	writeFileSync(
		join(hostRoot, "etc/os-release"),
		'ID=debian\nVERSION_ID="13"\n',
	);
	writeFileSync(join(hostRoot, "var/lib/dpkg/status"), STATUS);
	const errors: string[] = [];
	const vulns = createVulns({
		db,
		clock: opts.now ?? (() => NOW),
		jobs,
		vmStore,
		machines: () => [{ id: VM_ID, name: "dev-debian-01" } as Machine],
		...(opts.docker
			? {
					docker: {
						driver: {
							images: async () => [
								{
									id: `sha256:${"b".repeat(64)}`,
									repoTags: ["registry:3"],
									repoDigests: [],
									sizeBytes: 1,
									createdAt: null,
								},
							],
						},
						updates: { usedRefs: async () => ["registry:3"] },
						needsLogin: () => opts.needsLogin ?? false,
					},
				}
			: {}),
		onError: (what, e) => errors.push(`${what}: ${String(e)}`),
		config: {
			bin: fake.bin,
			cacheDir: join(dir, "cache"),
			tmpDir: join(dir, "scratch"),
			hostRoot,
		},
		schedule: { tickMs: 3_600_000, firstDelayMs: 3_600_000, zone: "UTC" },
	});
	return { db, jobs, vulns, errors };
}

const stops: Vulns[] = [];
afterEach(() => {
	for (const v of stops.splice(0)) v.stop();
});

describe("the service", () => {
	test("registers the three kinds and a requested scan runs, with the host, the VM and the image", async () => {
		const { jobs, vulns } = setup({ docker: true });
		stops.push(vulns);
		const r = await vulns.scan("all");
		expect(r.queued).toBe(false);
		await jobs.ended(r.jobId as string);
		expect(jobs.get(r.jobId as string)?.state).toBe("succeeded");
		expect(
			vulns.store
				.targets()
				.map((t) => t.kind)
				.sort(),
		).toEqual(["host", "image", "vm"]);
		expect(vulns.store.lastEndedRun()).toMatchObject({
			result: "ok",
			scope: "all",
		});
	});

	test("a second request while a scan runs is queued, then runs", async () => {
		const { jobs, vulns } = setup();
		stops.push(vulns);
		const first = await vulns.scan("all");
		const second = await vulns.scan([{ kind: "host", ref: "host" }]);
		expect(second).toEqual({ jobId: null, queued: true });
		await jobs.ended(first.jobId as string);
		await until(() => jobs.list({ kind: "vuln.scan" }).length === 2);
		const active = jobs.list({ active: true });
		expect(active.length).toBeLessThanOrEqual(1);
	});

	test("Check new image needs Docker", () => {
		const { vulns } = setup();
		stops.push(vulns);
		expect(() =>
			vulns.checkImage("registry:3", `sha256:${"c".repeat(64)}`),
		).toThrow("Docker is not available");
	});

	test("Check new image starts the job; an image that needs a login is refused by the job", async () => {
		const { jobs, vulns } = setup({ docker: true, needsLogin: true });
		stops.push(vulns);
		const r = await vulns.checkImage("registry:3", `sha256:${"c".repeat(64)}`);
		await jobs.ended(r.jobId as string);
		expect(jobs.get(r.jobId as string)).toMatchObject({
			kind: "vuln.image.check",
			state: "failed",
		});
		expect(fake.calls()).toEqual([]);
	});
});

describe("scans after an install or an update", () => {
	const scansOf = (jobs: JobService) =>
		jobs.list({ kind: "vuln.scan" }).map((j) => j.target);

	test("a VM upgrade that succeeded scans that VM", async () => {
		const { jobs, vulns } = setup();
		vulns.start();
		stops.push(vulns);
		const j = await jobs.start("maintenance.vm.upgrade", { machineId: VM_ID });
		await jobs.ended(j.id);
		await until(() => scansOf(jobs).length === 1);
		expect(scansOf(jobs)).toEqual([VM_ID]);
	});

	test("an image update that succeeded scans that image", async () => {
		const { jobs, vulns } = setup({ docker: true });
		vulns.start();
		stops.push(vulns);
		const j = await jobs.start("image.update", {
			ref: "registry:3",
			redeploy: true,
		});
		await jobs.ended(j.id);
		await until(() => scansOf(jobs).length === 1);
		expect(scansOf(jobs)).toEqual(["registry:3"]);
	});

	test("a failed upgrade or update scans nothing", async () => {
		const { jobs, vulns } = setup();
		vulns.start();
		stops.push(vulns);
		const a = await jobs.start("maintenance.vm.upgrade", {
			machineId: VM_ID,
			fail: true,
		});
		await jobs.ended(a.id);
		const b = await jobs.start("image.update", {
			ref: "x:1",
			redeploy: false,
			fail: true,
		});
		await jobs.ended(b.id);
		await new Promise((r) => setTimeout(r, 100));
		expect(scansOf(jobs)).toEqual([]);
	});

	test("the host's apt upgrade scans the host", async () => {
		const { jobs, vulns } = setup();
		stops.push(vulns);
		vulns.hostUpgraded();
		await until(() => scansOf(jobs).length === 1);
		expect(scansOf(jobs)).toEqual(["host"]);
	});

	test("after stop nothing is triggered", async () => {
		const { jobs, vulns } = setup();
		vulns.start();
		vulns.stop();
		const j = await jobs.start("maintenance.vm.upgrade", { machineId: VM_ID });
		await jobs.ended(j.id);
		await new Promise((r) => setTimeout(r, 100));
		expect(scansOf(jobs)).toEqual([]);
	});
});

describe("dbStatus", () => {
	test.each([
		[0.5, "ok", 0],
		[3, "ok", 3],
		[4, "old", 4],
		[7, "old", 7],
		[8, "too-old", 8],
	])("a database %s days old is %s", async (days, state, ageDays) => {
		fake.setVersion(NOW - days * DAY_MS);
		const { vulns } = setup();
		stops.push(vulns);
		const s = await vulns.dbStatus();
		expect(s).toMatchObject({ state, ageDays, dbDate: NOW - days * DAY_MS });
		if (state === "ok") expect(s.message).toBeNull();
		else expect(s.message).toContain(`${ageDays} days old`);
		if (state === "too-old") expect(s.message).toContain("scans are paused");
	});

	test("no database yet, no binary, a broken binary", async () => {
		fake.setVersion(null);
		const a = setup();
		stops.push(a.vulns);
		expect(await a.vulns.dbStatus()).toMatchObject({
			state: "missing",
			dbDate: null,
		});

		rmSync(fake.bin);
		const b = setup();
		stops.push(b.vulns);
		expect(await b.vulns.dbStatus()).toMatchObject({
			state: "not-installed",
			message: "Scanner not installed; run the installer",
		});
	});

	test("the answer is kept for a minute, then read again", async () => {
		let now = NOW;
		const { vulns } = setup({ now: () => now });
		stops.push(vulns);
		expect((await vulns.dbStatus()).state).toBe("ok");
		fake.setVersion(NOW - 9 * DAY_MS);
		expect((await vulns.dbStatus()).state).toBe("ok");
		now += 61_000;
		expect((await vulns.dbStatus()).state).toBe("too-old");
	});

	test("a finished database update makes the next answer fresh", async () => {
		const { jobs, vulns } = setup();
		vulns.start();
		stops.push(vulns);
		fake.setVersion(NOW - 9 * DAY_MS);
		expect((await vulns.dbStatus()).state).toBe("too-old");
		fake.setVersion(NOW);
		const r = await vulns.queue.submit({
			kind: "vuln.db.update",
			params: {},
			key: "db",
		});
		await jobs.ended(r.jobId as string);
		expect((await vulns.dbStatus()).state).toBe("ok");
	});
});
