import { createHost } from "@neo/host";
import {
	type ActivityRow,
	ProcessesOverviewEvent as Event,
	type ProcessesOverviewEvent,
} from "@neo/shared";
import { expect, test } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { createProcessOverview } from "./wiring.js";

type Sample = Extract<ProcessesOverviewEvent, { kind: "sample" }>;

const networkRow = (
	kind: "container" | "vm",
	key: string,
	name: string,
	netRxBps: number,
): ActivityRow => ({
	kind,
	key,
	name,
	stack: null,
	service: null,
	cpuPct: 0,
	memBytes: 0,
	ioReadBps: 0,
	ioWriteBps: 0,
	netRxBps,
	netTxBps: 1,
	usedBytes: null,
	totalBytes: null,
	pids: null,
	state: "running",
});

/** The overview over the mock host, as the app wires it, on a clock the test moves. */
function mockPanel(extra: { db?: Db } = {}) {
	let now = 1_800_000_000_000;
	let timers: { at: number; run: () => void }[] = [];
	const clock = () => now;
	const followed: string[] = [];
	/** As the storage service reports each probe of a share it makes. */
	const probe = { report: (_name: string, _at: number) => {} };
	const host = createHost({ NEO_HOST: "mock" }, { mockHelper: { now: clock } });
	const overview = createProcessOverview({
		host,
		docker: true,
		...extra,
		storage: {
			shareNames: () => [],
			onShareCheck: (listener) => {
				probe.report = listener;
				return () => {};
			},
		},
		clock,
		monotonic: clock,
		// the latest snapshot of the Activity app: containers by their name, machines by the name they show
		activity: {
			subscribe: () => {
				followed.push("on");
				return () => void followed.push("off");
			},
			snapshot: () => ({
				at: now,
				hostCpuCount: 8,
				memTotalBytes: 0,
				sources: {
					cgroups: { ok: true, reason: null },
					docker: { ok: true, reason: null },
					libvirt: { ok: true, reason: null },
				},
				rows: [
					networkRow("container", "immich_server", "immich_server", 100),
					networkRow("container", "immich_postgres", "immich_postgres", 200),
					networkRow("vm", "some-uuid", "web-01", 300),
					{
						...networkRow("vm", "host", "Host", 0),
						kind: "host",
						ioReadBps: 1000,
						ioWriteBps: 500,
					},
				],
			}),
		},
		timers: {
			setTimeout: (run, ms) => {
				const timer = { at: now + ms, run };
				timers.push(timer);
				return timer;
			},
			clearTimeout: (handle) => {
				timers = timers.filter((t) => t !== handle);
			},
		},
		onError: (error) => {
			throw error;
		},
	});
	const settle = async () => {
		for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
	};
	const advance = async (ms: number) => {
		const end = now + ms;
		await settle();
		for (;;) {
			const next = timers
				.filter((t) => t.at <= end)
				.sort((a, b) => a.at - b.at)[0];
			if (!next) break;
			timers = timers.filter((t) => t !== next);
			now = next.at;
			next.run();
			await settle();
		}
		now = end;
	};
	return { overview, advance, followed, probe };
}

test("the mock host answers the scene: immich likely, then nobody, then only requests, then idle", async () => {
	const { overview, advance, followed, probe } = mockPanel();
	// what a recorder gets: every look, with the time of day it was taken
	const ticks: number[] = [];
	overview.onTick((tick) => ticks.push(tick.at));
	overview.start();
	let last: ProcessesOverviewEvent | null = null;
	const stop = overview.watch("s1", "processes", (event) => {
		last = event;
	});
	const at = async (second: number, done: number) => {
		await advance((second - done) * 1000);
		return Event.parse(last) as Sample;
	};

	// busy: immich reads photos
	const busy = await at(21, 0);
	expect(busy.answer).toMatchObject({
		state: "data",
		share: "photos",
		direction: "read",
		who: { certainty: "likely", names: ["immich-server"], more: 0 },
		why: "moved",
		file: "/2024/IMG_0412.HEIC",
	});
	const row = (event: Sample, name: string) =>
		event.processes.find((p) => p.name === name);
	expect(row(busy, "python3")?.nas[0]).toMatchObject({
		share: "photos",
		certainty: "possible",
	});
	expect(row(busy, "immich-server")?.app).toEqual({
		kind: "stack",
		name: "immich",
		service: "immich-server",
	});
	// the file Docker cannot place is shown as the app sees it
	expect(row(busy, "filebrowser")?.nas[0]?.files[0]).toMatchObject({
		place: "app",
		path: "/srv/Home Videos/beach-2019.mov",
	});
	expect(row(busy, "Kernel")?.app.kind).toBe("kernel");
	expect(
		["immich-server", "postgres", "qemu-system-x86", "node"].map((name) => {
			const process = row(busy, name);
			return [process?.net?.rxBps, process?.net?.basis, process?.netSharedWith];
		}),
	).toEqual([
		[100, "own", 0],
		[200, "app", 2],
		[300, "own", 0],
		// neod itself is a program of the host: what its own sockets moved
		[6 * 1024, "tcp", 0],
	]);
	expect(row(busy, "caddy")?.net).toEqual({
		rxBps: 1200 * 1024,
		txBps: 1200 * 1024,
		basis: "tcp",
	});
	// no socket of it was ever seen
	expect(row(busy, "dockerd")?.net).toBeNull();
	// the kernel's connection to the NAS carries what the share is read at
	expect(row(busy, "NFS client (kernel)")).toMatchObject({
		pid: 0,
		net: { rxBps: 12 * 1024 * 1024 + 900 * 1024, basis: "tcp" },
	});
	expect(busy.shares.map((s) => s.share)).toEqual([
		"backups",
		"media",
		"photos",
	]);

	// unnamed: media is read and nobody here holds it
	const unnamed = await at(45, 21);
	expect(unnamed.answer).toMatchObject({
		state: "data",
		share: "media",
		who: null,
		why: "nobody-open",
	});

	// requests: jellyfin holds a folder, media is only listed and checked
	const requests = await at(66, 45);
	expect(requests.answer).toMatchObject({
		state: "requests",
		share: "media",
		openNames: ["filebrowser", "jellyfin"],
	});
	expect(row(requests, "jellyfin")?.nas[0]).toMatchObject({
		share: "media",
		certainty: "open",
		folders: true,
	});

	const idle = await at(84, 66);
	expect(idle.answer.state).toBe("idle");

	// a probe of neod's own is counted against the share it was made on
	probe.report("photos", 0);
	const checked = await at(87, 84);
	expect(checked.shares.map((s) => [s.share, s.neodChecks])).toEqual([
		["backups", 0],
		["media", 0],
		["photos", 1],
	]);

	// the Activity app was followed for as long as the page was open
	expect(followed).toEqual(["on"]);
	expect(ticks.length).toBeGreaterThan(20);
	expect(ticks.at(-1)).toBeGreaterThan(1_800_000_000_000 + 80_000);
	stop();
	expect(followed).toEqual(["on", "off"]);
	overview.stop();
});

test("the mock host's minutes are recorded in the database", async () => {
	const db = openDb(":memory:");
	runMigrations(db);
	const { overview, advance } = mockPanel({ db });
	overview.start();
	await advance(150_000);
	overview.stop();

	const all = (sql: string) =>
		db.$client.prepare(sql).all() as Record<string, unknown>[];
	const first = 1_800_000_000_000;
	expect(all("select minute from process_recorded order by minute")).toEqual([
		{ minute: first },
		{ minute: first + 60_000 },
	]);
	// the server's drives, from the Activity app's host row: 1,000 + 500 bytes a second
	const [recorded] = all(
		`select seconds, disk_bytes from process_recorded where minute = ${first + 60_000}`,
	);
	expect(recorded).toEqual({ seconds: 60, disk_bytes: 90_000 });
	expect(
		all(`select share from share_minute where minute = ${first}`).map(
			(r) => r.share,
		),
	).toEqual(expect.arrayContaining(["media", "photos"]));
	const immich = all(
		`select app, service, nas from process_minute where minute = ${first} and program = 'immich-server'`,
	);
	expect(immich).toMatchObject([{ app: "immich", service: "immich-server" }]);
	expect(JSON.parse(immich[0]?.nas as string)).toMatchObject([
		{ share: "photos", files: [{ path: "/2024/IMG_0412.HEIC" }] },
	]);
	// the traffic of the host's programs, and of the kernel's connection, is in the minute
	const network = all(
		`select program, app_kind, net_rx_bytes, net_tx_bytes from process_minute where minute = ${first + 60_000} and net_rx_bytes + net_tx_bytes > 0`,
	);
	for (const program of ["caddy", "node", "NFS client (kernel)"])
		expect(network.map((r) => r.program)).toContain(program);
	// 60 s of 6 KiB
	expect(network.find((r) => r.program === "node")?.net_rx_bytes).toBe(
		60 * 6 * 1024,
	);
	// no mount source gets into the tables
	expect(JSON.stringify(all("select * from process_minute"))).not.toMatch(
		/192\.168\.|\/mnt\/neo/,
	);
	db.$client.close();
});
