import { type ItemConfig, NeoError, type RestoreRequest } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../../context.js";
import { appRouter } from "../../routers/index.js";
import { opId, waitFor } from "../../stacks/test-support.js";
import { type BrowseRig, browseRig } from "../browse/test-support.js";

// A volume Docker named itself (a `VOLUME` of an image, `- /data` in a compose file) has no compose project label and a new
// random name whenever its container is made anew. A stack's backup knows it by the service and the path that has it.

const COMPOSE =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - /data\n      - named:/named\nvolumes:\n  named: {}\n";
const RANDOM = /[0-9a-f]{64}/;
const PLACE = "unnamed volume web · /data";

let t: BrowseRig;
let stackId: string;
let itemId: string;

beforeEach(async () => {
	t = await browseRig();
	await t.rig.deploy("app", COMPOSE);
	const row = t.rig.h.service.store.byName("app");
	if (!row) throw new Error("no stack");
	stackId = row.id;
	itemId = `stack-${row.id}`;
});
afterEach(async () => {
	await t.close();
});

const docker = () => t.rig.h.host.docker;

async function act(action: "up" | "down" | "stop") {
	const { jobId } = await t.rig.h.service.action({
		name: "app" as never,
		action,
		opId: opId(),
	});
	await t.rig.h.jobs.ended(jobId);
	await waitFor(() => !t.rig.h.service.busyByName().has("app"), "idle");
}

/** The containers are made anew, so Docker makes a new unnamed volume; the old one stays behind. */
async function redeploy() {
	await act("down");
	await act("up");
}

async function mountedAt(target: string): Promise<string> {
	const found = (await docker().containers({ project: "app", all: true }))
		.flatMap((c) => c.mounts ?? [])
		.find((m) => m.target === target)?.volume;
	if (!found) throw new Error(`nothing at ${target}`);
	return found;
}

async function config() {
	const c = await t.items.getConfig(itemId);
	if (c.kind !== "stack") throw new Error("not a stack");
	return c;
}

const atData = async () =>
	(await config()).volumes.filter((v) => v.mount?.path === "/data");

async function switchData(enabled: boolean, from?: ItemConfig) {
	const c = from ?? (await config());
	if (c.kind !== "stack") throw new Error("not a stack");
	await t.items.setConfig(itemId, {
		...c,
		volumes: c.volumes.map((v) =>
			v.mount?.path === "/data" ? { ...v, enabled } : v,
		),
	});
}

async function backup() {
	t.rig.h.now.value += 60_000;
	const { jobId } = await t.rig.service.runNow("app");
	await t.rig.done(jobId);
	expect(t.rig.h.jobs.get(jobId)?.state).toBe("succeeded");
	const snap = t.rig.restic.repo?.snapshots.at(-1);
	if (!snap) throw new Error("no snapshot");
	return snap;
}

async function missing() {
	t.rig.h.now.value += 61_000;
	await t.rig.service.refreshParts("app");
	return t.rig.service.missingParts(stackId);
}

const restoreCalls = () => t.rig.restic.calledWith("restore");

async function restore(
	pointId: string,
	what: RestoreRequest["what"],
	where: "copy" | "in-place",
) {
	const started = await t.items.restore({
		itemId,
		pointId,
		what,
		where,
		...(where === "in-place" ? { confirm: "app" } : {}),
	});
	if (started.chain)
		await waitFor(
			() => t.items.restoreChain(started.chain as string)?.state !== "running",
			"the chain",
		);
	await t.rig.done(started.jobId);
	return t.rig.h.jobs.get(started.jobId);
}

/** Where restic was told to take `/data/<held>` from a snapshot to. */
const restoredInto = (held: string) =>
	restoreCalls()
		.flatMap((c) => c.spec.mounts)
		.find((m) => m.target === `/restore/data/${held}`)?.source;

/** A second container of the service `web`, with its own unnamed volume. */
function replica(name = "b".repeat(64)) {
	const containers = docker().containers.bind(docker());
	const volumes = docker().volumes.bind(docker());
	docker().containers = async (filter) => {
		const list = await containers(filter);
		const web = list.find((c) => c.project === "app" && c.service === "web");
		if (!web) return list;
		return [
			...list,
			{
				...web,
				id: "c".repeat(64),
				name: "app-web-2",
				labels: { ...web.labels, "com.docker.compose.container-number": "2" },
				mounts: (web.mounts ?? []).map((m) =>
					m.target === "/data" ? { ...m, volume: name } : m,
				),
			},
		];
	};
	docker().volumes = async () => [
		...(await volumes()),
		{
			name,
			driver: "local",
			labels: { "com.docker.volume.anonymous": "" },
			mountpoint: `/var/lib/docker/volumes/${name}/_data`,
			options: {},
			createdAt: null,
		},
	];
	return name;
}

describe("what is listed", () => {
	test("an unnamed volume is listed by its service and path, switched on, never called by its random name", async () => {
		const name = await mountedAt("/data");
		expect(await atData()).toEqual([
			{
				name,
				enabled: true,
				nfs: false,
				mount: { service: "web", path: "/data" },
				label: "web · /data",
			},
		]);
		// the named one is as before
		expect((await config()).volumes[0]).toEqual({
			name: "app_named",
			enabled: true,
			nfs: false,
		});
	});

	test("the switch keeps its choice when a redeploy gives the volume a new name", async () => {
		const before = await mountedAt("/data");
		await switchData(false);
		await redeploy();
		const after = await mountedAt("/data");
		expect(after).not.toBe(before);
		expect(await atData()).toMatchObject([{ name: after, enabled: false }]);
		const snap = await backup();
		expect(snap.paths).toEqual(expect.not.arrayContaining([`/data/${after}`]));
		await switchData(true);
		await redeploy();
		expect(await atData()).toMatchObject([{ enabled: true }]);
	});

	test("a page loaded before the redeploy still switches the volume at that path", async () => {
		const loaded = await config();
		await redeploy();
		await switchData(false, loaded);
		expect(await atData()).toMatchObject([
			{ name: await mountedAt("/data"), enabled: false },
		]);
	});

	test("a stopped stack keeps its volume listed, and a backup takes it", async () => {
		const name = await mountedAt("/data");
		await act("stop");
		expect(await atData()).toMatchObject([{ name, enabled: true }]);
		expect((await backup()).paths).toContain(`/data/${name}`);
		expect(await missing()).toEqual([]);
	});

	test("a container that is not a service of the app does not count: a one-off run, a container without a service", async () => {
		const containers = docker().containers.bind(docker());
		const volumes = docker().volumes.bind(docker());
		const oneOff = "d".repeat(64);
		const bare = "e".repeat(64);
		docker().containers = async (filter) => {
			const list = await containers(filter);
			const web = list.find((c) => c.project === "app");
			if (!web) return list;
			const other = (
				name: string,
				volume: string,
				target: string,
				labels: Record<string, string>,
				service: string | null,
			) => ({
				...web,
				id: volume,
				name,
				service,
				labels,
				mounts: [
					{
						type: "volume" as const,
						source: `/var/lib/docker/volumes/${volume}/_data`,
						target,
						rw: true,
						volume,
					},
				],
			});
			return [
				...list,
				other(
					"app-web-run-1",
					oneOff,
					"/data",
					{ ...web.labels, "com.docker.compose.oneoff": "True" },
					"web",
				),
				other("by-hand", bare, "/other", {}, null),
			];
		};
		docker().volumes = async () => [
			...(await volumes()),
			...[oneOff, bare].map((name) => ({
				name,
				driver: "local",
				labels: {},
				mountpoint: `/var/lib/docker/volumes/${name}/_data`,
				options: {},
				createdAt: null,
			})),
		];
		expect((await config()).volumes.map((v) => v.name)).toEqual([
			"app_named",
			await mountedAt("/data"),
		]);
	});

	test("two containers of one service: both volumes are listed and saved, one switch for the path", async () => {
		const first = await mountedAt("/data");
		const second = replica();
		expect((await atData()).map((v) => [v.name, v.label])).toEqual([
			[first, "app-web-1 · /data"],
			[second, "app-web-2 · /data"],
		]);
		const snap = await backup();
		expect(snap.paths).toEqual(
			expect.arrayContaining([`/data/${first}`, `/data/${second}`]),
		);
		expect(await missing()).toEqual([]);
		await switchData(false);
		expect((await atData()).map((v) => v.enabled)).toEqual([false, false]);
	});
});

describe("what a backup takes and what is missing", () => {
	test("a backup saves it, empty as it is, and nothing is missing then", async () => {
		const name = await mountedAt("/data");
		const snap = await backup();
		expect(snap.paths).toContain(`/data/${name}`);
		expect(snap.tags).toContain(`volume:${name}`);
		const call = t.rig.restic.calledWith("backup").at(-1);
		expect(call?.spec.mounts).toContainEqual({
			source: name,
			target: `/data/${name}`,
			readOnly: true,
			type: "volume",
		});
		expect(await missing()).toEqual([]);
	});

	test("a backup made before the volume was known leaves the stack incomplete, in plain words", async () => {
		await switchData(false);
		await backup();
		await switchData(true);
		expect(await missing()).toEqual([PLACE]);
	});

	test("after a redeploy the new volume is missing until a backup holds it", async () => {
		await backup();
		await redeploy();
		expect(await missing()).toEqual([PLACE]);
		const now = await mountedAt("/data");
		expect((await backup()).paths).toContain(`/data/${now}`);
		expect(await missing()).toEqual([]);
	});

	test("a volume left behind by a removed container is not taken for the current one", async () => {
		const old = await mountedAt("/data");
		await redeploy();
		const now = await mountedAt("/data");
		expect((await docker().volumes()).map((v) => v.name)).toContain(old);
		expect((await atData()).map((v) => v.name)).toEqual([now]);
		const snap = await backup();
		expect(snap.paths).not.toContain(`/data/${old}`);
	});

	test("missing is said when no container of the service has a volume at the path, and only once the newest backup lacks it", async () => {
		await backup();
		await act("down");
		// the newest backup holds what was at the path
		expect(await missing()).toEqual([]);
		expect(await atData()).toEqual([
			expect.objectContaining({ gone: true, enabled: true }),
		]);
		t.rig.h.now.value += 60_000;
		const { jobId } = await t.rig.service.runNow("app");
		await t.rig.done(jobId);
		const run = t.rig.h.jobs.get(jobId);
		expect(run?.state).toBe("succeeded");
		expect(run?.result?.note).toContain(
			"web has no volume at /data now, so it was not backed up",
		);
		expect(String(run?.result?.note)).not.toMatch(RANDOM);
		expect(await missing()).toEqual([PLACE]);
		// the item says it is one that no next backup takes either
		await t.items.setEnabled(itemId, true);
		expect(t.items.get(itemId)).toMatchObject({
			state: "incomplete",
			missing: [PLACE],
			missingGone: [PLACE],
		});
		// switched off, it is not asked for again, and the place is forgotten: a volume that comes back there is on by default
		await switchData(false);
		expect(await missing()).toEqual([]);
		expect(await atData()).toEqual([]);
		await act("up");
		expect(await atData()).toMatchObject([{ enabled: true }]);
	});

	test("a named volume at the path now means nothing is missing there", async () => {
		await backup();
		const containers = docker().containers.bind(docker());
		docker().containers = async (filter) =>
			(await containers(filter)).map((c) => ({
				...c,
				mounts: (c.mounts ?? []).map((m) =>
					m.target === "/data" ? { ...m, volume: "app_named" } : m,
				),
			}));
		expect(await atData()).toEqual([]);
	});
});

describe("restoring", () => {
	test("a backup says which unnamed volumes it holds, by their places", async () => {
		const name = await mountedAt("/data");
		const snap = await backup();
		expect((await t.items.points(itemId))[0]).toMatchObject({
			pointId: snap.id,
			unnamed: [{ name, label: "web · /data" }],
		});
	});

	test("in place after a redeploy the data goes into the volume the service has now", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		await redeploy();
		const now = await mountedAt("/data");
		// as the sheet asks for it: by the volume of today
		const job = await restore(
			snap.id,
			{ kind: "volume", name: now },
			"in-place",
		);
		expect(job?.state).toBe("succeeded");
		expect(restoredInto(held)).toBe(now);
		expect(restoreCalls().at(-1)?.args).toContain(`/data/${held}`);
		const aside = t.rig.restic.shells.at(-1);
		expect(aside?.mounts).toContainEqual(
			expect.objectContaining({ source: now, target: "/v" }),
		);
		// and by the name the backup holds
		await restore(snap.id, { kind: "volume", name: held }, "in-place");
		expect(restoredInto(held)).toBe(now);
	});

	test("with no volume at the path now: a sentence, and nothing is touched", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		await act("down");
		await expect(
			restore(snap.id, { kind: "volume", name: held }, "in-place"),
		).rejects.toThrow(/web has no volume at \/data now.*as a copy/);
		expect(restoreCalls()).toEqual([]);
		expect(t.rig.restic.shells).toEqual([]);
	});

	test("as a copy it needs no volume there, and two paths of one service get two copies", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		await act("down");
		const before = (await docker().volumes()).map((v) => v.name);
		const job = await restore(snap.id, { kind: "volume", name: held }, "copy");
		expect(job?.state).toBe("succeeded");
		const made = (await docker().volumes())
			.map((v) => v.name)
			.filter((n) => !before.includes(n));
		expect(made).toEqual([
			expect.stringMatching(
				/^app-web-data-[0-9a-f]{4}-restored-[0-9]{8}-[0-9]{4}$/,
			),
		]);
		expect(restoredInto(held)).toBe(made[0]);
		expect(job?.result?.restoredTo).toBe(made[0]);
	});

	test("a backup that holds no volume of that path says so", async () => {
		await switchData(false);
		const snap = await backup();
		const now = await mountedAt("/data");
		await expect(
			restore(snap.id, { kind: "volume", name: now }, "in-place"),
		).rejects.toThrow(
			"This backup holds no copy of the unnamed volume web · /data",
		);
		expect(restoreCalls()).toEqual([]);
	});

	test("the whole stack in place after a redeploy: every volume into the one of today", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		await redeploy();
		const now = await mountedAt("/data");
		await restore(snap.id, { kind: "whole" }, "in-place");
		expect(restoredInto(held)).toBe(now);
		expect(restoredInto("app_named")).toBe("app_named");
	});

	test("a backup of one container gives a second one nothing: in place and as a copy say so", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		const second = replica();
		for (const where of ["in-place", "copy"] as const)
			await expect(
				restore(snap.id, { kind: "volume", name: second }, where),
			).rejects.toThrow(
				"This backup holds no volume of container 2 of web at /data",
			);
		expect(restoreCalls()).toEqual([]);
		// the first container's still goes back
		await restore(snap.id, { kind: "volume", name: held }, "in-place");
		expect(restoredInto(held)).toBe(held);
	});

	test("a restore that fails half way says where the old content is, by the place first", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		t.rig.restic.fail.restore = "no space left on device";
		const job = await restore(
			snap.id,
			{ kind: "volume", name: held },
			"in-place",
		);
		expect(job?.state).toBe("failed");
		expect(JSON.stringify(job)).toContain(
			`inside the volume of web · /data (${held})`,
		);
	});

	test("the sentence for the whole stack says what can still be done", async () => {
		const snap = await backup();
		await act("down");
		await expect(
			restore(snap.id, { kind: "whole" }, "in-place"),
		).rejects.toThrow(/\. The other parts can be restored one by one\.$/);
	});

	test("the backup's list is read once to check several volumes", async () => {
		const first = await mountedAt("/data");
		const second = replica();
		const snap = await backup();
		const before = t.rig.restic.calledWith("snapshots").length;
		await t.rig.service.checkVolumeRestores("app", snap.id, [first, second]);
		expect(t.rig.restic.calledWith("snapshots").length).toBe(before + 1);
	});

	test("the whole stack in place is refused before anything changes when one volume has nowhere to go", async () => {
		const snap = await backup();
		await act("down");
		await expect(
			restore(snap.id, { kind: "whole" }, "in-place"),
		).rejects.toThrow(/web has no volume at \/data now.*Nothing was changed/);
		expect(restoreCalls()).toEqual([]);
		expect(t.rig.restic.shells).toEqual([]);
	});

	test("two containers after a redeploy: each volume goes back to the container of the same number", async () => {
		const first = await mountedAt("/data");
		const second = replica();
		const snap = await backup();
		await redeploy();
		const now = await mountedAt("/data");
		await restore(snap.id, { kind: "whole" }, "in-place");
		expect(restoredInto(first)).toBe(now);
		// the second container's volume is the same as before here (the fake replica keeps its name)
		expect(restoredInto(second)).toBe(second);
	});

	test("picked files of an older backup go into the volume of today", async () => {
		const held = await mountedAt("/data");
		t.rig.restic.synthVolumes = true;
		const snap = await backup();
		snap.files ??= new Map();
		snap.files.set(`/data/${held}/a.txt`, Buffer.from("A"));
		await redeploy();
		const now = await mountedAt("/data");
		const job = await restore(
			snap.id,
			{ kind: "paths", paths: [`/data/${held}/a.txt`] },
			"in-place",
		);
		expect(job?.state).toBe("succeeded");
		expect(restoredInto(held)).toBe(now);
		expect(job?.result?.restoredTo).toBe("the unnamed volume web · /data");
		expect(JSON.stringify(job?.result?.keptAsideAll)).not.toMatch(RANDOM);
	});

	test("a named volume restores as before", async () => {
		const snap = await backup();
		await redeploy();
		await restore(snap.id, { kind: "volume", name: "app_named" }, "in-place");
		expect(restoredInto("app_named")).toBe("app_named");
	});
});

/** A redeploy that happens after the restore was planned: from the job's first look at the repository, /data is another volume. */
function redeployedUnderTheJob() {
	const runOnce = docker().runOnce.bind(docker());
	const containers = docker().containers.bind(docker());
	const next = "f".repeat(64);
	let moved = false;
	docker().runOnce = async (spec) => {
		if (spec.args.includes("cat")) moved = true;
		return runOnce(spec);
	};
	docker().containers = async (filter) => {
		const list = await containers(filter);
		if (!moved) return list;
		return list.map((c) => ({
			...c,
			mounts: (c.mounts ?? []).map((m) =>
				m.target === "/data" ? { ...m, volume: next } : m,
			),
		}));
	};
}

/** The stack takes another operation up while the restore reads the backup. */
function busyOncePlanned() {
	const plan = t.rig.service.volumePlan.bind(t.rig.service);
	const busy = t.rig.h.service.busyByName.bind(t.rig.h.service);
	let taken = false;
	t.rig.service.volumePlan = async (...args) => {
		const out = await plan(...args);
		taken = true;
		return out;
	};
	t.rig.h.service.busyByName = () =>
		taken ? new Map([["app", "down" as never]]) : busy();
}

/** Single files of the unnamed volume, in a backup of it. */
async function withFile() {
	const held = await mountedAt("/data");
	t.rig.restic.synthVolumes = true;
	const snap = await backup();
	snap.files ??= new Map();
	snap.files.set(`/data/${held}/a.txt`, Buffer.from("A"));
	const what = { kind: "paths" as const, paths: [`/data/${held}/a.txt`] };
	return { held, snap, what };
}

describe("what may change between planning a restore and writing", () => {
	test("a redeploy before the job: nothing is written into the volume left behind, and the app runs again", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		redeployedUnderTheJob();
		const job = await restore(
			snap.id,
			{ kind: "volume", name: held },
			"in-place",
		);
		expect(job?.state).toBe("failed");
		expect(JSON.stringify(job)).toContain("nothing was touched");
		expect(restoreCalls()).toEqual([]);
		expect(t.rig.restic.shells).toEqual([]);
		const containers = await docker().containers({
			project: "app",
			all: true,
		});
		expect(containers.every((c) => c.state === "running")).toBe(true);
	});

	test("picked files are not written into a volume left behind either, also without stopping the stack", async () => {
		const { snap, what } = await withFile();
		redeployedUnderTheJob();
		const job = await restore(snap.id, what, "in-place");
		expect(job?.state).toBe("failed");
		expect(JSON.stringify(job)).toContain("nothing was touched");
		expect(restoreCalls()).toEqual([]);
		expect(t.rig.restic.shells).toEqual([]);
	});

	test("Docker not answering at that question: nothing is moved, the app is started again, the job failed", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		const runOnce = docker().runOnce.bind(docker());
		const containers = docker().containers.bind(docker());
		let gone = false;
		docker().runOnce = async (spec) => {
			if (spec.args.includes("cat")) gone = true;
			return runOnce(spec);
		};
		docker().containers = async (filter) => {
			// only the job's question asks for the stopped ones too
			if (gone && filter?.all) throw new Error("docker is not answering");
			return containers(filter);
		};
		const job = await restore(
			snap.id,
			{ kind: "volume", name: held },
			"in-place",
		);
		expect(job?.state).toBe("failed");
		expect(JSON.stringify(job)).toContain("docker is not answering");
		expect(restoreCalls()).toEqual([]);
		expect(t.rig.restic.shells).toEqual([]);
		const after = await containers({ project: "app", all: true });
		expect(after.every((c) => c.state === "running")).toBe(true);
	});

	test("a stack that got busy while the backup was read is not restored into", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		busyOncePlanned();
		await expect(
			t.rig.service.restore({
				snapshotId: snap.id,
				stack: "app" as never,
				item: { kind: "volume", name: held },
				target: "in-place",
				confirm: "app",
				opId: opId(),
			}),
		).rejects.toThrow("app is busy");
	});

	test("nor are picked files", async () => {
		const { snap, what } = await withFile();
		busyOncePlanned();
		await expect(restore(snap.id, what, "in-place")).rejects.toThrow(
			"app is busy",
		);
	});

	test("a named volume goes back into a stack that was already down", async () => {
		const snap = await backup();
		await act("down");
		const job = await restore(
			snap.id,
			{ kind: "volume", name: "app_named" },
			"in-place",
		);
		expect(job?.state).toBe("succeeded");
		expect(restoredInto("app_named")).toBe("app_named");
	});
});

/** What the restore sheet is told about the newest backup: through the router, which is what asks for the judgement. */
async function told() {
	const ctx = {
		session: { id: "s1", ownerId: "owner" },
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1",
		services: { backupItems: t.items },
		deps: {
			db: t.rig.h.db,
			clock: () => t.rig.h.now.value,
			config: { features: ["docker", "docker.backups"] },
			auth: { isActive: () => true },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context;
	const [point] = await appRouter
		.createCaller(ctx)
		.backups.items.points({ id: itemId });
	if (!point) throw new Error("no restore point");
	return point;
}

/** The app has this volume at web's /data now. */
function nowAtData(name: string, labels: Record<string, string>) {
	const containers = docker().containers.bind(docker());
	const volumes = docker().volumes.bind(docker());
	docker().containers = async (filter) =>
		(await containers(filter)).map((c) => ({
			...c,
			mounts: (c.mounts ?? []).map((m) =>
				m.target === "/data" ? { ...m, volume: name } : m,
			),
		}));
	docker().volumes = async () => [
		...(await volumes()),
		{
			name,
			driver: "local",
			labels,
			mountpoint: `/var/lib/docker/volumes/${name}/_data`,
			options: {},
			createdAt: null,
		},
	];
}

/** A second service `worker` that mounts web's volume too; `withoutWeb` takes web away again. */
function sharedWithWorker() {
	const containers = docker().containers.bind(docker());
	let web = true;
	docker().containers = async (filter) => {
		const list = await containers(filter);
		const first = list.find((c) => c.project === "app" && c.service === "web");
		if (!first) return list;
		const worker = {
			...first,
			id: "9".repeat(64),
			name: "app-worker-1",
			service: "worker",
		};
		return [...list.filter((c) => web || c !== first), worker];
	};
	return {
		withoutWeb: () => {
			web = false;
		},
	};
}

const copyWorks = async (pointId: string, name: string) =>
	expect(
		(await restore(pointId, { kind: "volume", name }, "copy"))?.state,
	).toBe("succeeded");

/** The sentence the sheet shows is the one the restore itself gives, for one volume and for the whole stack. */
async function blockedAs(pointId: string, held: string, why: RegExp) {
	const point = await told();
	expect(point.unnamed?.[0]?.blocked).toMatch(why);
	expect(point.wholeBlocked).toMatch(why);
	expect(point.wholeBlocked).toMatch(
		/The other parts can be restored one by one\.$/,
	);
	await expect(
		restore(pointId, { kind: "volume", name: held }, "in-place"),
	).rejects.toThrow(why);
	await expect(restore(pointId, { kind: "whole" }, "in-place")).rejects.toThrow(
		why,
	);
	expect(restoreCalls()).toEqual([]);
	// the ways out it names work: this one as a copy, another part by itself
	await copyWorks(pointId, held);
	const other = await restore(
		pointId,
		{ kind: "volume", name: "app_named" },
		"in-place",
	);
	expect(other?.state).toBe("succeeded");
}

describe("what the restore sheet is told: the judgement of the restore itself", () => {
	test("a named volume at the path counts as there: nothing is blocked, and the data goes into it", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		nowAtData("app_data", { "com.docker.compose.project": "app" });
		const point = await told();
		expect(point.unnamed).toEqual([{ name: held, label: "web · /data" }]);
		expect(point.wholeBlocked).toBeUndefined();
		expect(point.lacking).toBeUndefined();
		await restore(snap.id, { kind: "volume", name: held }, "in-place");
		expect(restoredInto(held)).toBe("app_data");
		await restore(snap.id, { kind: "whole" }, "in-place");
		expect(restoredInto(held)).toBe("app_data");
	});

	test("a place that is gone", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		await act("down");
		await blockedAs(
			snap.id,
			held,
			/web has no volume at \/data now.*as a copy/,
		);
	});

	test("a volume on the NAS at the path", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		nowAtData("app_nas", {
			"com.docker.compose.project": "app",
			"dev.neo.nas": "nas",
		});
		await blockedAs(snap.id, held, /is on the NAS now.*as a copy/);
	});

	test("another stack's volume at the path", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		nowAtData("other_data", { "com.docker.compose.project": "other" });
		await blockedAs(snap.id, held, /not this stack's own.*as a copy/);
	});

	test("two containers now, one held: it goes back, and the sheet says the other is not in the backup", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		replica();
		const point = await told();
		expect(point.unnamed?.[0]?.blocked).toBeUndefined();
		expect(point.wholeBlocked).toBeUndefined();
		expect(point.lacking).toEqual(["web · /data (holds 1 of 2)"]);
		await restore(snap.id, { kind: "whole" }, "in-place");
		expect(restoredInto(held)).toBe(held);
	});

	test("two containers then, one now: the first one's goes back, the second one's only as a copy", async () => {
		const first = await mountedAt("/data");
		const containers = docker().containers.bind(docker());
		const second = replica();
		const snap = await backup();
		docker().containers = containers;
		const point = await told();
		const of = (name: string) => point.unnamed?.find((v) => v.name === name);
		expect(of(first)?.blocked).toBeUndefined();
		expect(of(second)?.blocked).toMatch(/cannot tell which volume.*as a copy/);
		expect(point.wholeBlocked).toMatch(/as a copy.*one by one\.$/);
		await expect(
			restore(snap.id, { kind: "whole" }, "in-place"),
		).rejects.toThrow(/cannot tell which volume/);
		await copyWorks(snap.id, second);
		await restore(snap.id, { kind: "volume", name: first }, "in-place");
		expect(restoredInto(first)).toBe(first);
	});

	test("Docker not answering for the judgement: the backups are still listed, and nothing is said about them", async () => {
		await mountedAt("/data");
		const snap = await backup();
		docker().containers = async () => {
			throw new Error("docker is not answering");
		};
		const point = await told();
		expect(point.pointId).toBe(snap.id);
		expect(point.unnamed?.[0]?.label).toBe("web · /data");
		expect(point.unnamed?.[0]?.blocked).toBeUndefined();
		expect(point.wholeBlocked).toBeUndefined();
	});

	test("a point says which named volumes and whether the project folder are in it", async () => {
		const held = await mountedAt("/data");
		const snap = await backup();
		const point = await told();
		const named = snap.tags
			.filter((tag) => tag.startsWith("volume:"))
			.map((tag) => tag.slice("volume:".length))
			.filter((name) => name !== held);
		expect(named.length).toBeGreaterThan(0);
		expect(point.volumes).toEqual(named);
		expect(point.projectDir).toBe(snap.tags.includes("project"));
	});

	test("an older backup is said to lack the volume", async () => {
		await switchData(false);
		await backup();
		await switchData(true);
		const point = await told();
		expect(point.unnamed).toBeUndefined();
		expect(point.lacking).toEqual(["web · /data"]);
	});

	test("a volume two services share, the first of them gone: nothing is blocked and the restore goes through", async () => {
		const held = await mountedAt("/data");
		const worker = sharedWithWorker();
		const snap = await backup();
		worker.withoutWeb();
		const point = await told();
		expect(point.unnamed?.[0]?.blocked).toBeUndefined();
		expect(point.wholeBlocked).toBeUndefined();
		expect(point.lacking).toBeUndefined();
		const job = await restore(
			snap.id,
			{ kind: "volume", name: held },
			"in-place",
		);
		expect(job?.state).toBe("succeeded");
		expect(restoredInto(held)).toBe(held);
	});
});

describe("a whole restore that stops half way", () => {
	test.each([
		[
			"The volume of web at /data is on the NAS now. Nothing was changed. Restore it as a copy.",
			"The volume of web at /data is on the NAS now. Restore it as a copy.",
		],
		[
			"the unnamed volume web · /data changed while the restore was starting; nothing was touched, start it again",
			"the unnamed volume web · /data changed while the restore was starting, start it again",
		],
	])(
		"a later part that is refused does not say that nothing was changed: %s",
		async (refusal, said) => {
			await mountedAt("/data");
			const snap = await backup();
			// the stack changes between two parts: the second one is refused with the sentence of a restore of its own
			const real = t.rig.service.restore.bind(t.rig.service);
			let parts = 0;
			t.rig.service.restore = async (input, opts) => {
				parts += 1;
				if (parts === 1) return real(input, opts);
				throw new NeoError("INVALID", refusal);
			};
			const started = await t.items.restore({
				itemId,
				pointId: snap.id,
				what: { kind: "whole" },
				where: "in-place",
				confirm: "app",
			});
			const chain = () => t.items.restoreChain(started.chain as string);
			await waitFor(() => chain()?.state !== "running", "the chain");
			expect(chain()).toMatchObject({ state: "failed", message: said });
		},
	);
});

describe("the safety copy of an auto-update", () => {
	const mount = async () =>
		(await t.rig.service.mountsOf("app")).find(
			(m) => m.label === "web · /data",
		);

	test("the choice keeps its id across a redeploy and the copy holds the volume of today", async () => {
		const first = await mount();
		expect(first).toMatchObject({ backupable: true, inSelection: true });
		expect(first?.id).not.toMatch(RANDOM);
		await redeploy();
		const now = await mountedAt("/data");
		const after = await mount();
		expect(after?.id).toBe(first?.id);
		expect(after?.volumes).toEqual([now]);
		const { jobId } = await t.rig.service.backupBeforeUpdate("app", {
			mounts: [first?.id as never],
			runId: "run1",
		});
		await t.rig.done(jobId);
		const snap = t.rig.restic.repo?.snapshots.at(-1);
		expect(snap?.paths).toEqual([`/data/${now}`]);
		expect(snap?.tags.some((tag) => tag.startsWith(`at:${now}:`))).toBe(true);
	});
});
