import type { HostDrivers } from "@neo/host";
import type { JobKind, JobView, NasMount } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { DiskService } from "./service.js";
import { DiskStore } from "./store.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const GIB = 2 ** 30;
const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (iso: string) => Date.parse(iso);

type Active = { id: string; kind: JobKind; params?: unknown }[];

function rig(
	opts: {
		zone?: string;
		mounts?: {
			mount: string;
			fstype: string;
			totalBytes: number;
			usedBytes: number;
		}[];
		shares?: Partial<NasMount>[];
		gate?: () => boolean;
	} = {},
) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	let now = at("2026-11-26T00:00:00Z");
	const store = new DiskStore(db, () => now);
	const started: { kind: string; params: unknown }[] = [];
	const cancelled: string[] = [];
	const active: Active = [];
	const logs: string[] = [];
	const errors: string[] = [];
	let listCalls = 0;
	const jobs = {
		async start(kind: JobKind, params: unknown) {
			started.push({ kind, params });
			active.push({ id: `job${started.length}`, kind, params });
			return { id: `job${started.length}`, kind } as unknown as JobView;
		},
		list(filter?: { active?: boolean; kind?: JobKind }) {
			listCalls += 1;
			return active.filter(
				(j) => !filter?.kind || j.kind === filter.kind,
			) as unknown as JobView[];
		},
		activeParams: (kind: JobKind) =>
			active.flatMap((j) =>
				j.kind === kind ? [{ id: j.id, params: j.params }] : [],
			),
		activeOn: () => [],
		get(id: string) {
			return (active.find((j) => j.id === id) ??
				null) as unknown as JobView | null;
		},
		async cancel(id: string) {
			cancelled.push(id);
			const i = active.findIndex((j) => j.id === id);
			if (i >= 0) active.splice(i, 1);
		},
	};
	const host = {
		activity: {
			facts: async () => ({
				mounts: opts.mounts ?? [
					{
						mount: "/",
						fstype: "ext4",
						totalBytes: 100 * GIB,
						usedBytes: 40 * GIB,
					},
					{
						mount: "/var/lib/libvirt",
						fstype: "xfs",
						totalBytes: 200 * GIB,
						usedBytes: 190 * GIB,
					},
					{
						mount: "/data",
						fstype: "zfs",
						totalBytes: 10 * GIB,
						usedBytes: 1 * GIB,
					},
				],
			}),
		},
	} as unknown as HostDrivers;
	const shares: NasMount[] = (opts.shares ?? [
		{
			spec: {
				name: "media",
				server: "nas.lan",
				export: "/vol/media",
				version: "3",
				readOnly: false,
			},
			status: {
				name: "media",
				state: "mounted",
				since: 1,
				message: null,
				sizeBytes: 1000 * GIB,
				freeBytes: 250 * GIB,
			},
		},
		{
			spec: {
				name: "backup",
				server: "nas.lan",
				export: "/vol/backup",
				version: "3",
				readOnly: false,
			},
			status: {
				name: "backup",
				state: "unmounted",
				since: null,
				message: null,
				sizeBytes: null,
				freeBytes: null,
			},
		},
	]) as NasMount[];
	const service = new DiskService({
		store,
		jobs: jobs as never,
		host,
		storage: { list: async () => shares },
		clock: () => now,
		zone: opts.zone ?? "UTC",
		...(opts.gate ? { gate: opts.gate } : {}),
		log: (line) => logs.push(line),
		onError: (what, error) => errors.push(`${what}: ${String(error)}`),
	});
	return {
		service,
		store,
		started,
		cancelled,
		active,
		logs,
		errors,
		listCalls: () => listCalls,
		setNow: (t: number) => {
			now = t;
		},
		finishJobs: () => {
			active.length = 0;
		},
		setBusy: (kind: JobKind | null) => {
			for (let i = active.length - 1; i >= 0; i--)
				if (active[i]?.kind !== "disk.scan") active.splice(i, 1);
			if (kind) active.push({ id: "busy", kind });
		},
	};
}

describe("filesystems", () => {
	test("the local file systems of the host and the mounted NAS shares, with used, free and percent", async () => {
		const { service } = rig();
		const list = await service.filesystems("local");
		expect(list).toEqual([
			{
				mount: "/",
				device: "",
				fsType: "ext4",
				kind: "local",
				sizeBytes: 100 * GIB,
				usedBytes: 40 * GIB,
				freeBytes: 60 * GIB,
				usedPercent: 40,
			},
			{
				mount: "/var/lib/libvirt",
				device: "",
				fsType: "xfs",
				kind: "local",
				sizeBytes: 200 * GIB,
				usedBytes: 190 * GIB,
				freeBytes: 10 * GIB,
				usedPercent: 95,
			},
			{
				mount: "/mnt/neo/media",
				device: "nas.lan:/vol/media",
				fsType: "nfs",
				kind: "nas",
				sizeBytes: 1000 * GIB,
				usedBytes: 750 * GIB,
				freeBytes: 250 * GIB,
				usedPercent: 75,
			},
		]);
	});

	test("a type the helper cannot scan (zfs) and a share that is not mounted are left out; a file system without size is too", async () => {
		const { service } = rig({
			mounts: [
				{ mount: "/", fstype: "ext4", totalBytes: 0, usedBytes: 0 },
				{ mount: "/data", fstype: "zfs", totalBytes: 10, usedBytes: 1 },
			],
		});
		expect((await service.filesystems("local")).map((f) => f.mount)).toEqual([
			"/mnt/neo/media",
		]);
	});

	test("without the storage service there are only local ones, and a failing source does not hide the other", async () => {
		const r = rig();
		const noStorage = new DiskService({
			store: r.store,
			jobs: {} as never,
			host: {
				activity: {
					facts: async () => ({
						mounts: [
							{ mount: "/", fstype: "ext4", totalBytes: 10, usedBytes: 5 },
						],
					}),
				},
			} as never,
			clock: Date.now,
			zone: "UTC",
			onError: () => {},
		});
		expect((await noStorage.filesystems("local")).map((f) => f.mount)).toEqual([
			"/",
		]);
		const broken = new DiskService({
			store: r.store,
			jobs: {} as never,
			host: {
				activity: {
					facts: async () => {
						throw new Error("no");
					},
				},
			} as never,
			storage: { list: async () => [] },
			clock: Date.now,
			zone: "UTC",
			onError: (what) => r.errors.push(what),
		});
		expect(await broken.filesystems("local")).toEqual([]);
		expect(r.errors).toEqual(["the list of file systems"]);
	});
});

describe("start, stop, status", () => {
	test("Scan now scans every local root in one job", async () => {
		const r = rig();
		const { jobId } = await r.service.startScan({});
		expect(jobId).toBe("job1");
		expect(r.started).toEqual([
			{
				kind: "disk.scan",
				params: {
					roots: [
						{ root: "/", kind: "local" },
						{ root: "/var/lib/libvirt", kind: "local" },
					],
					origin: "manual",
				},
			},
		]);
	});

	test("one root: a local one or a mounted share; a NAS root is kind nas", async () => {
		const r = rig();
		await r.service.startScan({ root: "/var/lib/libvirt" });
		r.finishJobs();
		await r.service.startScan({ root: "/mnt/neo/media" });
		expect(r.started.map((s) => s.params)).toEqual([
			{
				roots: [{ root: "/var/lib/libvirt", kind: "local" }],
				origin: "manual",
			},
			{
				roots: [{ root: "/mnt/neo/media", kind: "nas" }],
				origin: "manual",
			},
		]);
	});

	test.each([
		["a folder that is no file system", "/etc"],
		["a share that is not mounted", "/mnt/neo/backup"],
		["a share that does not exist", "/mnt/neo/nope"],
		["a type that cannot be scanned", "/data"],
	])("%s is INVALID and starts nothing", async (_label, root) => {
		const r = rig();
		await expect(r.service.startScan({ root })).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(r.started).toEqual([]);
	});

	test("a second scan while one runs is CONFLICT", async () => {
		const r = rig();
		await r.service.startScan({});
		await expect(r.service.startScan({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(r.service.startScan({ root: "/" })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(r.started).toHaveLength(1);
	});

	test("two Scan now calls at the same moment start one job; the second gets the same job (review m-5)", async () => {
		const r = rig();
		const [a, b, c] = await Promise.all([
			r.service.startScan({}),
			r.service.startScan({}),
			r.service.startScan({}),
		]);
		expect(r.started).toHaveLength(1);
		expect(a.jobId).toBe("job1");
		expect(b.jobId).toBe("job1");
		expect(c.jobId).toBe("job1");
		// once the job runs, a further call is the CONFLICT it always was
		await expect(r.service.startScan({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
		// and after the job a new start works again
		r.finishJobs();
		expect((await r.service.startScan({})).jobId).toBe("job2");
	});

	test("a start that fails does not block the next one", async () => {
		const r = rig({ mounts: [] });
		await expect(r.service.startScan({})).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(r.service.startScan({})).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("with no local file system to scan, Scan now says so", async () => {
		const r = rig({ mounts: [] });
		await expect(r.service.startScan({})).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("stop cancels the running scan; with none it is NOT_FOUND", async () => {
		const r = rig();
		await expect(r.service.stopScan()).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await r.service.startScan({});
		await r.service.stopScan();
		expect(r.cancelled).toEqual(["job1"]);
	});

	test("status says which job runs and what each root's last run was", async () => {
		const r = rig();
		expect((await r.service.status("local")).running).toBeNull();
		await r.service.startScan({});
		const status = await r.service.status("local");
		expect(status.running).toMatchObject({ id: "job1" });
		expect(status.roots.map((x) => x.root)).toEqual([
			"/",
			"/var/lib/libvirt",
			"/mnt/neo/media",
		]);
		expect(status.roots[0]).toEqual({ root: "/", kind: "local", last: null });
	});
});

describe("the nightly scan", () => {
	test("starts once a day at 04:00 local time, not before and not again that day", async () => {
		const r = rig({ zone: "UTC" });
		const day = (hm: string, d = "26") => at(`2026-11-${d}T${hm}:00Z`);
		await r.service.tick(day("03:59"));
		expect(r.started).toHaveLength(0);
		await r.service.tick(day("04:00"));
		expect(r.started).toHaveLength(1);
		expect(r.started[0]?.params).toMatchObject({
			roots: [
				{ root: "/", kind: "local" },
				{ root: "/var/lib/libvirt", kind: "local" },
			],
		});
		r.finishJobs();
		for (const hm of ["04:01", "05:30", "12:00", "23:59"])
			await r.service.tick(day(hm));
		expect(r.started).toHaveLength(1);
		await r.service.tick(day("04:00", "27"));
		expect(r.started).toHaveLength(2);
	});

	test.each([
		[
			"spring DST in Berlin (04:00 CEST is 02:00Z)",
			"Europe/Berlin",
			"2026-03-28T23:00:00Z",
			"2026-03-29T01:59:00Z",
			"2026-03-29T02:00:00Z",
		],
		[
			"autumn DST in Berlin (04:00 CET is 03:00Z)",
			"Europe/Berlin",
			"2026-10-24T23:00:00Z",
			"2026-10-25T02:59:00Z",
			"2026-10-25T03:00:00Z",
		],
		[
			"a zone east of UTC (Auckland, 04:00 is 15:00Z the day before)",
			"Pacific/Auckland",
			"2026-11-25T13:00:00Z",
			"2026-11-25T14:59:00Z",
			"2026-11-25T15:00:00Z",
		],
	])(
		"%s: once, at local 04:00",
		async (_label, zone, before, justBefore, due) => {
			const r = rig({ zone });
			await r.service.tick(at(before));
			await r.service.tick(at(justBefore));
			expect(r.started).toHaveLength(0);
			await r.service.tick(at(due));
			expect(r.started).toHaveLength(1);
			r.finishJobs();
			await r.service.tick(at(due) + 30 * MIN);
			await r.service.tick(at(due) + 2 * HOUR);
			expect(r.started).toHaveLength(1);
		},
	);

	test("the nightly job says it is nightly, a click says it is manual (review m-4)", async () => {
		const r = rig();
		await r.service.tick(at("2026-11-26T04:00:00Z"));
		r.finishJobs();
		await r.service.startScan({});
		expect(
			r.started.map((s) => (s.params as { origin: string }).origin),
		).toEqual(["nightly", "manual"]);
	});

	test("a NAS scan that started after the planned time is not the night's scan of the local disks (review m-4)", async () => {
		const r = rig();
		r.setNow(at("2026-11-26T04:30:00Z"));
		r.store.begin("local", "/mnt/neo/media", "nas");
		await r.service.tick(at("2026-11-26T04:40:00Z"));
		expect(r.started).toHaveLength(1);
	});

	test("a nightly scan that started after the planned time counts for the night; a manual one does not, it would leave the night without its nightly row (review m-17)", async () => {
		const r = rig();
		const id = r.store.begin("local", "/", "local", "nightly");
		await r.store.finish(id, {
			root: "/",
			fsType: "ext4",
			device: "d",
			total: { disk: 1, size: 1 },
			files: 0,
			dirs: 1,
			unreadable: 0,
			skipped: [],
			complete: true,
			tree: { name: "/", disk: 1, size: 1, dir: true },
		});
		// the row was made at 2026-11-26T00:00Z; the planned time that matters is 04:00 of the 26th
		r.setNow(at("2026-11-26T04:30:00Z"));
		const late = r.store.begin("local", "/", "local", "nightly");
		expect(late).toBeGreaterThan(id);
		await r.service.tick(at("2026-11-26T04:40:00Z"));
		expect(r.started).toHaveLength(0);
	});

	test("a manual scan of the local disks after the planned time does not stand in for the night: the nightly scan still runs (review m-17)", async () => {
		const r = rig();
		r.setNow(at("2026-11-26T04:20:00Z"));
		r.store.begin("local", "/", "local"); // Scan now, while the night waited behind a backup
		await r.service.tick(at("2026-11-26T04:25:00Z"));
		expect(r.started).toHaveLength(1);
		expect(r.started[0]?.params).toMatchObject({ origin: "nightly" });
	});

	test("a second start for another root while one is on its way is a CONFLICT, the same root shares the job (review m-17)", async () => {
		const r = rig();
		const first = r.service.startScan({ root: "/" });
		const same = r.service.startScan({ root: "/" });
		const other = r.service.startScan({ root: "/mnt/neo/media" });
		await expect(other).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await first).jobId).toBe("job1");
		expect((await same).jobId).toBe("job1");
		expect(r.started).toHaveLength(1);
		// a start for everything is not the start of one root either
		r.finishJobs();
		const one = r.service.startScan({ root: "/" });
		await expect(r.service.startScan({})).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await one;
	});

	test("neod started late the same morning still runs it; after 6 hours past the planned time the night is missed", async () => {
		const a = rig();
		await a.service.tick(at("2026-11-26T09:30:00Z"));
		expect(a.started).toHaveLength(1);
		const b = rig();
		await b.service.tick(at("2026-11-26T10:30:00Z"));
		expect(b.started).toHaveLength(0);
	});

	test("it waits while a VM backup, a volume backup, an update run or an image build runs, asking again every 5 minutes", async () => {
		const r = rig();
		r.setBusy("vm.backup");
		await r.service.tick(at("2026-11-26T04:00:00Z"));
		const afterFirst = r.listCalls();
		await r.service.tick(at("2026-11-26T04:01:00Z"));
		await r.service.tick(at("2026-11-26T04:04:00Z"));
		expect(r.listCalls()).toBe(afterFirst);
		expect(r.started).toHaveLength(0);
		await r.service.tick(at("2026-11-26T04:05:00Z"));
		expect(r.listCalls()).toBeGreaterThan(afterFirst);
		expect(r.started).toHaveLength(0);
		r.setBusy(null);
		await r.service.tick(at("2026-11-26T04:09:00Z"));
		expect(r.started).toHaveLength(0);
		await r.service.tick(at("2026-11-26T04:10:00Z"));
		expect(r.started).toHaveLength(1);
	});

	test.each([
		"vm.backup",
		"volume.backup",
		"autoupdate.run",
		"image.build",
	] as const)("%s alone holds it back", async (kind) => {
		const r = rig();
		r.setBusy(kind);
		await r.service.tick(at("2026-11-26T04:00:00Z"));
		expect(r.started).toHaveLength(0);
	});

	test("other jobs (a stack deploy) do not hold it back", async () => {
		const r = rig();
		r.setBusy("stack.deploy");
		await r.service.tick(at("2026-11-26T04:00:00Z"));
		expect(r.started).toHaveLength(1);
	});

	test("after 3 hours of waiting it gives up for the night, says so in the log, and tries again the next night", async () => {
		const r = rig();
		r.setBusy("vm.backup");
		for (let m = 0; m <= 190; m += 5)
			await r.service.tick(at("2026-11-26T04:00:00Z") + m * MIN);
		expect(r.started).toHaveLength(0);
		expect(r.logs.filter((l) => /gave up/i.test(l))).toHaveLength(1);
		expect(r.logs.join("\n")).toMatch(/3 hours/);
		r.setBusy(null);
		await r.service.tick(at("2026-11-26T08:00:00Z"));
		expect(r.started).toHaveLength(0);
		await r.service.tick(at("2026-11-27T04:00:00Z"));
		expect(r.started).toHaveLength(1);
	});

	test("it does not start when a scan already runs, and a failing start is logged, not thrown", async () => {
		const r = rig();
		await r.service.startScan({});
		await r.service.tick(at("2026-11-26T04:00:00Z"));
		expect(r.started).toHaveLength(1);
		const bad = rig();
		(
			bad.service as unknown as {
				deps: { jobs: { start: () => Promise<never> } };
			}
		).deps.jobs.start = async () => {
			throw new Error("no room");
		};
		await expect(
			bad.service.tick(at("2026-11-26T04:00:00Z")),
		).resolves.toBeUndefined();
		expect(bad.errors.join("\n")).toContain("the nightly disk scan");
	});

	test("with no local file system it starts nothing and says nothing", async () => {
		const r = rig({ mounts: [] });
		await r.service.tick(at("2026-11-26T04:00:00Z"));
		expect(r.started).toEqual([]);
		expect(r.errors).toEqual([]);
	});
});

describe("on start", () => {
	test("rows a stopped server left running are failed", async () => {
		const r = rig();
		const id = r.store.begin("local", "/", "local");
		r.service.recover();
		expect(r.store.get(id)).toMatchObject({ state: "failed" });
		expect(r.store.get(id)?.error).toMatch(/restarted/);
	});
});

describe("the catch-up gate", () => {
	test("a night missed while neod was down waits for the gate, then the scan starts once", async () => {
		const r = rig({ zone: "UTC", gate: () => open });
		let open = false;
		const day = (hm: string) => at(`2026-11-26T${hm}:00Z`);
		await r.service.tick(day("05:00"));
		expect(r.started).toHaveLength(0);
		open = true;
		await r.service.tick(day("05:03"));
		expect(r.started).toHaveLength(1);
		r.finishJobs();
		await r.service.tick(day("05:04"));
		expect(r.started).toHaveLength(1);
	});
});
