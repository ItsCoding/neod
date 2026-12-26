import type { ProcDetails, ProcessScope } from "@neo/shared";
import { afterEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import type { ShareDelta } from "../../storage/nfs-activity.js";
import type { ProcessChange } from "./ended.js";
import { HistoryStore } from "./history-store.js";
import { type ContainerName, identify } from "./overview.js";
import { ProcessRecorder } from "./recorder.js";
import type { SamplerTick } from "./sampler.js";
import { type LookHolder, pathId, type SamplerEntry } from "./windows.js";

const MINUTE = 60_000;
const MIB = 1024 * 1024;
const T = Date.parse("2026-10-20T10:00:00Z");
const NAS = "192.168.1.10:/volume1";

interface Proc {
	pid: number;
	name: string;
	scope?: ProcessScope;
	kernel?: boolean;
	command?: string;
	/** What the helper gives the history of the command; the command itself when not told apart. */
	brief?: string;
	/** Not described yet: its app is not known. */
	undescribed?: boolean;
	/** Described, but the command line did not come back. */
	pending?: boolean;
}

interface Bytes {
	read?: number;
	write?: number;
	ticks?: number;
}

interface Held {
	path: string;
	moved?: number;
	kind?: "file" | "folder" | "cwd";
	access?: "read" | "write" | "readwrite" | null;
	deleted?: boolean;
}

interface Look {
	ms?: number;
	bytes?: Record<number, Bytes>;
	shares?: Record<string, Partial<ShareDelta>>;
	holders?: { pid: number; share?: string; files: Held[]; more?: number }[];
	probes?: string[];
	failed?: boolean;
	gap?: boolean;
	/** The list of open files was cut. */
	cut?: boolean;
	/** The share counters could not be read. */
	unread?: boolean;
	/** What the TCP sockets moved, by pid. */
	tcp?: {
		by?: Record<number, { rx?: number; tx?: number }>;
		nfs?: { rx: number; tx: number };
		partial?: boolean;
	};
}

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const container = (id: string): ProcessScope => ({
	kind: "container",
	name: id,
});
const unit = (name: string): ProcessScope => ({ kind: "unit", name });

function harness(
	options: {
		diskBps?: number;
		rowMax?: number;
		shares?: string[];
		maxRemembered?: number;
		maxPerMinute?: number;
	} = {},
) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const errors: unknown[] = [];
	const onError = (error: unknown) => void errors.push(error);
	const store = new HistoryStore({ db, onError, rowMax: options.rowMax });
	const recorder = new ProcessRecorder({
		store,
		diskBps: () => options.diskBps ?? 0,
		maxRemembered: options.maxRemembered,
		maxPerMinute: options.maxPerMinute,
		onError,
	});

	// the first look ends 5 s into the minute that begins at T: six looks of 10 s fall into it
	let wall = T - 5000;
	let mono = 500_000;
	const procs = new Map<number, Proc>();
	const containers = new Map<string, ContainerName>();
	const network = new Map<string, { rxBps: number; txBps: number }>();
	const names = options.shares ?? ["media", "photos"];
	const device = (share: string) => `0:${41 + names.indexOf(share)}`;

	const details = (pid: number): ProcDetails | undefined => {
		const p = procs.get(pid);
		if (!p || p.undescribed || p.kernel) return undefined;
		return {
			pid,
			startTime: 1,
			user: "user",
			command: p.command ?? `${p.name} --serve`,
			brief: p.brief ?? p.command ?? `${p.name} --serve`,
			scope: p.scope ?? { kind: "host", name: "host" },
			...(p.pending ? { command: "", brief: "", commandPending: true } : {}),
		};
	};

	const look = (l: Look = {}) => {
		const ms = l.ms ?? 10_000;
		const from = mono;
		mono += ms;
		wall += ms;
		const changes: ProcessChange[] = [...procs.values()].map((p) => ({
			pid: p.pid,
			startTime: 1,
			readBytes: l.bytes?.[p.pid]?.read ?? 0,
			writeBytes: l.bytes?.[p.pid]?.write ?? 0,
			ticks: l.bytes?.[p.pid]?.ticks ?? 0,
			ofChildren: false,
			isNew: false,
			unknownBytes: false,
		}));
		const holders: LookHolder[] = (l.holders ?? []).map((h) => {
			const share = h.share ?? "photos";
			const held = h.files.map((f, i) => ({
				fd: 3 + i,
				mountPoint: `/mnt/neo/${share}`,
				below: f.deleted ? "" : f.path,
				kind: f.kind ?? ("file" as const),
				access: f.access === undefined ? ("read" as const) : f.access,
				append: false,
				pos: 0,
				deleted: f.deleted ?? false,
				source: `${NAS}/${share}`,
				device: device(share),
			}));
			return {
				pid: h.pid,
				startTime: 1,
				share,
				held,
				moved: held.map((f, i) => ({
					mountPoint: f.mountPoint,
					below: f.below,
					kind: f.kind,
					access: f.access,
					movedBytes: h.files[i]?.moved ?? 0,
				})),
				seen: new Set(held.map(pathId)),
				more: h.more ?? 0,
			};
		});
		const entry: SamplerEntry = {
			from,
			at: mono,
			procMs: ms,
			sharesMs: l.gap || l.unread ? 0 : ms,
			gap: l.gap ?? false,
			shares: new Map(
				Object.entries(l.shares ?? {}).map(([name, delta]) => [
					name,
					{
						readBytes: 0,
						writeBytes: 0,
						dataOps: 0,
						listOps: 0,
						checkOps: 0,
						...delta,
					},
				]),
			),
			changes: l.failed ? null : changes,
			truncated: false,
			files: l.holders
				? {
						at: mono,
						holders,
						shares: names.map((name) => ({
							name,
							device: device(name),
							source: `${NAS}/${name}`,
						})),
						truncated: l.cut ?? false,
					}
				: null,
			failed: l.failed ?? l.unread ?? false,
			tcp: l.tcp
				? {
						ms,
						processes: new Map(
							Object.entries(l.tcp.by ?? {}).map(([pid, use]) => [
								`${pid}:1`,
								{ rx: use.rx ?? 0, tx: use.tx ?? 0 },
							]),
						),
						nfs: l.tcp.nfs ?? null,
						partial: l.tcp.partial ?? false,
					}
				: null,
		};
		const tick: SamplerTick = {
			at: wall,
			entry,
			probes: (l.probes ?? []).map((share) => ({ share, at: mono - 1000 })),
			groups: names.map((name) => ({
				label: name,
				members: [name],
				device: device(name),
			})),
			identify: (pid) =>
				identify(
					{
						pid,
						startTime: 1,
						name: procs.get(pid)?.name ?? `process ${pid}`,
						kernel: procs.get(pid)?.kernel ?? false,
					},
					details(pid),
					(id) => containers.get(id),
				),
			details,
			container: (id) => containers.get(id),
			network,
		};
		recorder.record(tick);
	};

	const rows = <T>(sql: string, ...args: unknown[]) =>
		db.$client.prepare(sql).all(...args) as T[];
	return {
		db,
		store,
		recorder,
		errors,
		procs,
		containers,
		network,
		look,
		/** Six looks of the same, then one quiet one that ends the minute. */
		minute(l: Look = {}) {
			for (let i = 0; i < 6; i += 1) look(l);
			look();
		},
		add(p: Proc) {
			procs.set(p.pid, p);
		},
		step: (ms: number) => {
			wall += ms;
		},
		wall: () => wall,
		rows,
		recorded: () =>
			rows<{ minute: number; seconds: number; disk_bytes: number }>(
				"select minute, seconds, disk_bytes from process_recorded order by minute",
			),
		shareRows: (minute = T) =>
			rows<Record<string, unknown>>(
				"select * from share_minute where minute = ? order by share",
				minute,
			),
		users(minute = T) {
			return rows<{
				app_kind: string;
				app: string;
				service: string | null;
				program: string;
				processes: number;
				command: string | null;
				read_bytes: number;
				write_bytes: number;
				net_rx_bytes: number;
				net_tx_bytes: number;
				cpu_ms: number;
				nas: string | null;
			}>(
				"select * from process_minute where minute = ? order by read_bytes + write_bytes desc, program",
				minute,
			).map((r) => ({
				...r,
				nas: r.nas === null ? null : (JSON.parse(r.nas) as unknown),
			}));
		},
	};
}

/** `postgres` in a container of the stack `immich`, several processes. */
function postgres(h: ReturnType<typeof harness>, count = 8) {
	h.containers.set("bbbbbbbbbbbb", {
		name: "immich_postgres",
		stack: "immich",
		service: "database",
		ownNetwork: true,
	});
	for (let i = 0; i < count; i += 1)
		h.add({
			pid: 200 + i,
			name: "postgres",
			scope: container("bbbbbbbbbbbb"),
		});
}

describe("a minute", () => {
	it("is rolled up from its looks and written when the next one begins", () => {
		const h = harness({ diskBps: 1000 });
		postgres(h);
		h.add({ pid: 2, name: "kthreadd", kernel: true });
		h.add({ pid: 3, name: "kworker/0:1", kernel: true });
		const bytes = {
			200: { read: 100, ticks: 2 },
			201: { write: 50, ticks: 1 },
			2: { write: 7 },
			3: { write: 3 },
		};
		for (let i = 0; i < 6; i += 1)
			h.look({
				bytes,
				shares: { photos: { checkOps: i === 0 ? 1 : 0 } },
				probes: i === 0 ? ["photos"] : [],
			});
		expect(h.recorded()).toEqual([]);
		h.look();
		expect(h.recorded()).toEqual([
			{ minute: T, seconds: 60, disk_bytes: 60_000 },
		]);
		expect(h.shareRows()).toEqual([
			{
				minute: T,
				share: "photos",
				read_bytes: 0,
				write_bytes: 0,
				data_ops: 0,
				list_ops: 0,
				check_ops: 1,
				neod_checks: 1,
				named: "nobody",
				partial: 0,
			},
		]);
		expect(h.users()).toEqual([
			{
				minute: T,
				app_kind: "stack",
				app: "immich",
				service: "database",
				program: "postgres",
				processes: 8,
				command: "postgres --serve",
				read_bytes: 600,
				write_bytes: 300,
				net_rx_bytes: 0,
				net_tx_bytes: 0,
				cpu_ms: 180,
				nas: null,
			},
			{
				minute: T,
				app_kind: "kernel",
				app: "Kernel",
				service: null,
				program: "Kernel",
				processes: 2,
				command: null,
				read_bytes: 0,
				write_bytes: 60,
				net_rx_bytes: 0,
				net_tx_bytes: 0,
				cpu_ms: 0,
				nas: null,
			},
		]);
		expect(h.errors).toEqual([]);
	});

	it("in which nothing happened is only recorded", () => {
		const h = harness();
		h.add({ pid: 1, name: "systemd", scope: unit("init.scope") });
		h.minute();
		expect(h.recorded()).toEqual([{ minute: T, seconds: 60, disk_bytes: 0 }]);
		expect(h.shareRows()).toEqual([]);
		expect(h.users()).toEqual([]);
	});

	it("says how much of it was measured: a look after a gap and one that read nothing do not count", () => {
		const h = harness();
		h.look();
		h.look({ gap: true, ms: 10_000 });
		h.look({ failed: true, gap: true });
		// the shares could be read although the processes could not
		h.look({ failed: true });
		h.look();
		h.look();
		h.look();
		expect(h.recorded()).toEqual([{ minute: T, seconds: 40, disk_bytes: 0 }]);
	});

	it("of which less than 10 s were seen is not written; with 10 s it is, and says so", () => {
		const h = harness();
		h.look({ ms: 9000 });
		h.step(MINUTE);
		h.look();
		h.step(MINUTE);
		h.look();
		expect(h.recorded()).toEqual([
			{ minute: T + MINUTE, seconds: 10, disk_bytes: 0 },
		]);
	});

	it("that was not measured at all is not written", () => {
		const h = harness();
		for (let i = 0; i < 6; i += 1) h.look({ failed: true, gap: true });
		h.look();
		expect(h.recorded()).toEqual([]);
	});

	it("keeps the same program of two apps apart", () => {
		const h = harness();
		h.add({ pid: 10, name: "node", scope: unit("neo.service") });
		h.add({ pid: 11, name: "node" });
		h.minute({ bytes: { 10: { write: 5 }, 11: { write: 7 } } });
		expect(h.users().map((u) => [u.app_kind, u.app, u.write_bytes])).toEqual([
			["host", "Host", 42],
			["service", "neo", 30],
		]);
	});

	it("folds programs that live shorter than one look by name, and names no app for them", () => {
		const h = harness();
		for (let i = 0; i < 6; i += 1) {
			h.procs.clear();
			// two new ones at every look
			h.add({ pid: 100 + i, name: "dd", undescribed: true });
			h.add({ pid: 200 + i, name: "dd", undescribed: true });
			h.look({
				bytes: { [100 + i]: { read: 10 }, [200 + i]: { read: 1 } },
			});
		}
		h.look();
		expect(h.users()).toMatchObject([
			{
				app_kind: "unknown",
				app: "",
				service: null,
				program: "dd",
				processes: 2,
				command: null,
				read_bytes: 66,
			},
		]);
	});

	it("files a process that was described a look later under its app, the bytes of before included", () => {
		const h = harness();
		h.add({
			pid: 30,
			name: "restic",
			scope: unit("backup.service"),
			undescribed: true,
		});
		h.look({ bytes: { 30: { read: 5 } } });
		h.procs.set(30, {
			pid: 30,
			name: "restic",
			scope: unit("backup.service"),
		});
		h.look({ bytes: { 30: { read: 5 } } });
		h.procs.clear();
		for (let i = 0; i < 5; i += 1) h.look();
		expect(h.users()).toMatchObject([
			{ app_kind: "service", app: "backup", read_bytes: 10 },
		]);
	});
});

describe("which programs are kept", () => {
	const many = (h: ReturnType<typeof harness>, n: number) => {
		const bytes: Record<number, Bytes> = {};
		for (let i = 1; i <= n; i += 1) {
			h.add({ pid: i, name: `local${i}`, scope: unit(`local${i}.service`) });
			bytes[i] = { read: (n + 1 - i) * 1000 };
		}
		return bytes;
	};

	it("the ten biggest, and a holder of a moved share beside them however small", () => {
		const h = harness();
		const bytes = many(h, 14);
		h.add({ pid: 50, name: "jellyfin", scope: unit("jellyfin.service") });
		h.minute({
			bytes,
			shares: { media: { listOps: 200 } },
			holders: [
				{
					pid: 50,
					share: "media",
					files: [{ path: "/Movies", kind: "folder", access: "read" }],
				},
			],
		});
		const users = h.users();
		expect(users.map((u) => u.program)).toEqual([
			...Array.from({ length: 10 }, (_, i) => `local${i + 1}`),
			"jellyfin",
		]);
		expect(users.at(-1)).toMatchObject({
			read_bytes: 0,
			nas: [
				{
					share: "media",
					certainty: "open",
					files: [{ path: "/Movies", place: "share" }],
					more: 0,
				},
			],
		});
	});

	it("at most five more, the surest first", () => {
		const h = harness();
		const bytes = many(h, 10);
		const holders = [];
		for (let i = 0; i < 7; i += 1) {
			h.add({
				pid: 100 + i,
				name: `holder${i}`,
				scope: unit(`holder${i}.service`),
			});
			holders.push({ pid: 100 + i, files: [{ path: `/f${i}`, moved: 0 }] });
		}
		// the last one reads and moves what the share moved
		holders[6] = { pid: 106, files: [{ path: "/f6", moved: 100 }] };
		bytes[106] = { read: 100 };
		h.minute({
			bytes,
			shares: { photos: { readBytes: 100 } },
			holders,
		});
		const users = h.users();
		expect(users).toHaveLength(15);
		const kept = users.filter((u) => u.program.startsWith("holder"));
		expect(kept).toHaveLength(5);
		expect(kept.map((u) => u.program)).toContain("holder6");
	});

	it("a program with nothing moved and no file on a moved share is not written, whatever CPU it used", () => {
		const h = harness();
		h.add({ pid: 1, name: "busy" });
		h.add({ pid: 2, name: "idle-holder" });
		h.minute({
			bytes: { 1: { ticks: 500 } },
			shares: { media: { checkOps: 1 } },
			probes: ["media"],
			holders: [
				{
					pid: 2,
					share: "media",
					files: [{ path: "/private-idle-file" }],
				},
			],
		});
		expect(h.users()).toEqual([]);
		expect(h.shareRows()).toHaveLength(1);
	});
});

describe("the NAS", () => {
	/** A reader in a file of `photos`, in step with the share. */
	const reader = (files: Held[], more = 0) => ({
		bytes: { 100: { read: 10 * MIB } },
		shares: { photos: { readBytes: 10 * MIB, dataOps: 10 } },
		holders: [{ pid: 100, files, more }],
	});
	const immich = (h: ReturnType<typeof harness>) =>
		h.add({
			pid: 100,
			name: "immich-server",
			scope: unit("immich.service"),
		});

	it("judges the minute as a whole and keeps five files, those that moved first, none deleted", () => {
		const h = harness();
		immich(h);
		h.minute(
			reader(
				// as the helper lists them: regular files first, so none of those is missing
				[
					{ path: "/quiet-1" },
					{ path: "/gone", deleted: true },
					{ path: "/quiet-2" },
					{ path: "/quiet-3" },
					{ path: "/quiet-4" },
					{ path: "/2024/IMG_0412.HEIC", moved: 10 * MIB },
					{ path: "/dir", kind: "folder" },
				],
				3,
			),
		);
		expect(h.shareRows()[0]).toMatchObject({
			read_bytes: 60 * MIB,
			named: "likely",
		});
		expect(h.users()[0]?.nas).toEqual([
			{
				share: "photos",
				certainty: "likely",
				files: [
					{ path: "/2024/IMG_0412.HEIC", place: "share" },
					{ path: "/quiet-1", place: "share" },
					{ path: "/quiet-2", place: "share" },
					{ path: "/quiet-3", place: "share" },
					{ path: "/quiet-4", place: "share" },
				],
				// the folder, and the three the helper did not list
				more: 4,
			},
		]);
	});

	it("stores no mount source and no deleted file's name", () => {
		const h = harness();
		immich(h);
		h.minute(
			reader([
				{ path: "/a", moved: 10 * MIB },
				{ path: "/gone", deleted: true },
			]),
		);
		const all = JSON.stringify([
			h.rows("select * from process_minute"),
			h.rows("select * from share_minute"),
		]);
		expect(all).toContain("/a");
		expect(all).not.toContain("192.168.1.10");
		expect(all).not.toContain("volume1");
		expect(all).not.toContain("/mnt/neo");
	});

	it("a write that reaches the NAS after the minute is still the writer's, in the minute it arrives", () => {
		const h = harness();
		h.add({ pid: 70, name: "cp" });
		const holds = [
			{
				pid: 70,
				files: [{ path: "/copy", access: "write" as const, moved: 5 * MIB }],
			},
		];
		// written to the file in the last 20 s of the first minute, sent to the NAS in the next
		for (let i = 0; i < 4; i += 1) h.look();
		for (let i = 0; i < 2; i += 1)
			h.look({ bytes: { 70: { write: 5 * MIB } }, holders: holds });
		// the share moved, so the files are looked at; the file is closed by now
		h.look({
			shares: { photos: { writeBytes: 10 * MIB, dataOps: 20 } },
			holders: [],
		});
		for (let i = 0; i < 6; i += 1) h.look();
		const next = T + MINUTE;
		expect(h.shareRows(T)).toEqual([]);
		expect(h.shareRows(next)).toMatchObject([
			{ share: "photos", write_bytes: 10 * MIB, named: "likely" },
		]);
		expect(h.users(T)).toMatchObject([
			{ program: "cp", write_bytes: 10 * MIB, nas: null },
		]);
		expect(h.users(next)).toMatchObject([
			{
				program: "cp",
				write_bytes: 0,
				nas: [
					{
						share: "photos",
						certainty: "likely",
						files: [{ path: "/copy", place: "share" }],
					},
				],
			},
		]);
	});

	it("still has the 35 s before a minute whose first look was late", () => {
		const h = harness();
		h.add({ pid: 70, name: "cp" });
		h.step(-64_000);
		h.look();
		// 49 s before the minute: written to the file
		h.look({
			bytes: { 70: { write: 5 * MIB } },
			holders: [
				{
					pid: 70,
					files: [{ path: "/copy", access: "write", moved: 5 * MIB }],
				},
			],
		});
		for (let i = 0; i < 3; i += 1) h.look();
		// 24 s after the look before: the minute's looks reach back to 19 s before it
		h.look({ ms: 24_000 });
		h.look({
			shares: { photos: { writeBytes: 5 * MIB, dataOps: 10 } },
			holders: [],
		});
		for (let i = 0; i < 4; i += 1) h.look();
		h.look();
		expect(h.shareRows()).toMatchObject([{ share: "photos", named: "likely" }]);
	});

	it("after a look that failed nobody is likely", () => {
		const h = harness();
		immich(h);
		const l = reader([{ path: "/a", moved: 10 * MIB }]);
		h.look(l);
		h.look({ ...l, failed: true });
		for (let i = 0; i < 4; i += 1) h.look(l);
		h.look();
		expect(h.shareRows()[0]?.named).not.toBe("likely");
	});
});

describe("the edges of what is counted", () => {
	it("counts a look for its own minute only", () => {
		const h = harness();
		for (let i = 0; i < 6; i += 1)
			h.look({ shares: { photos: { readBytes: 100 } } });
		for (let i = 0; i < 6; i += 1)
			h.look({ shares: { photos: { readBytes: 1 } } });
		h.look();
		expect(h.shareRows(T)).toMatchObject([{ read_bytes: 600 }]);
		expect(h.shareRows(T + MINUTE)).toMatchObject([{ read_bytes: 6 }]);
	});

	it("takes no time and no network from a look that covers more than 25 s, and no network from one after a gap", () => {
		const h = harness();
		postgres(h, 1);
		h.network.set("container:immich_postgres", { rxBps: 100, txBps: 0 });
		h.look();
		h.look();
		h.look({ ms: 26_000 });
		h.look({ gap: true, ms: 4000 });
		h.look({ ms: 5000 });
		h.look();
		expect(h.recorded()).toMatchObject([{ seconds: 25 }]);
		expect(h.users()).toMatchObject([{ net_rx_bytes: 2500 }]);
	});

	it("gives a container on the host's network none of the host's traffic", () => {
		const h = harness();
		h.containers.set("cccccccccccc", {
			name: "on_host",
			stack: null,
			service: null,
			ownNetwork: false,
		});
		h.add({ pid: 1, name: "nginx", scope: container("cccccccccccc") });
		h.network.set("container:on_host", { rxBps: 5000, txBps: 5000 });
		h.minute({ bytes: { 1: { read: 1 } } });
		expect(h.users()).toMatchObject([{ net_rx_bytes: 0, net_tx_bytes: 0 }]);
	});

	it("has a row for a writer that ended before the minute in which its write reaches the NAS", () => {
		const h = harness();
		h.add({ pid: 70, name: "cp", scope: unit("copy.service") });
		for (let i = 0; i < 4; i += 1) h.look();
		for (let i = 0; i < 2; i += 1)
			h.look({
				bytes: { 70: { write: 5 * MIB } },
				holders: [
					{
						pid: 70,
						files: [{ path: "/copy", access: "write", moved: 5 * MIB }],
					},
				],
			});
		h.procs.clear();
		h.look({
			shares: { photos: { writeBytes: 10 * MIB, dataOps: 20 } },
			holders: [],
		});
		for (let i = 0; i < 6; i += 1) h.look();
		expect(h.users(T + MINUTE)).toMatchObject([
			{
				program: "cp",
				app: "copy",
				processes: 1,
				command: "cp --serve",
				write_bytes: 0,
				nas: [{ share: "photos", certainty: "likely" }],
			},
		]);
	});

	it("does not give up what it knows of a process for a later look that knows less", () => {
		const h = harness();
		const restic = {
			pid: 30,
			name: "restic",
			scope: unit("backup.service"),
		};
		h.add(restic);
		h.look({ bytes: { 30: { read: 5 } } });
		h.add({ ...restic, undescribed: true });
		for (let i = 0; i < 6; i += 1) h.look({ bytes: { 30: { read: 5 } } });
		expect(h.users()).toMatchObject([
			{ app_kind: "service", app: "backup", read_bytes: 30 },
		]);
	});

	it("never counts more checks of neod's own than the share was asked", () => {
		const h = harness();
		h.look({
			shares: { photos: { checkOps: 1 } },
			probes: ["photos", "photos"],
		});
		for (let i = 0; i < 6; i += 1) h.look();
		expect(h.shareRows()).toMatchObject([{ check_ops: 1, neod_checks: 1 }]);
	});
});

describe("what could not be seen", () => {
	const read = { shares: { photos: { readBytes: MIB, dataOps: 1 } } };
	const seen = (h: ReturnType<typeof harness>) =>
		h.rows<Record<string, number>>(
			"select seconds, share_seconds, process_seconds, processes_partial from process_recorded where minute = ?",
			T,
		);
	const judged = (h: ReturnType<typeof harness>) =>
		h.shareRows().map((r) => [r.share, r.named, r.partial]);

	it("is nobody's only when neod looked at everything", () => {
		const h = harness();
		h.add({ pid: 100, name: "rsync" });
		h.minute({ ...read, holders: [] });
		expect(seen(h)).toEqual([
			{
				seconds: 60,
				share_seconds: 60,
				process_seconds: 60,
				processes_partial: 0,
			},
		]);
		expect(judged(h)).toEqual([["photos", "nobody", 0]]);
	});

	it("says that the programs could not be read", () => {
		const h = harness();
		h.minute({ ...read, failed: true });
		expect(seen(h)).toEqual([
			{
				seconds: 60,
				share_seconds: 60,
				process_seconds: 0,
				processes_partial: 1,
			},
		]);
		expect(judged(h)).toEqual([["photos", "nobody", 1]]);
	});

	it("says that not every file could be looked at", () => {
		const h = harness();
		h.add({ pid: 100, name: "rsync" });
		h.minute({ ...read, holders: [], cut: true });
		expect(seen(h)[0]).toMatchObject({
			process_seconds: 60,
			processes_partial: 1,
		});
		expect(judged(h)).toEqual([["photos", "nobody", 1]]);
	});

	it("counts no seconds for share counters it could not read", () => {
		const h = harness();
		h.add({ pid: 100, name: "rsync" });
		h.minute({ unread: true });
		expect(seen(h)[0]).toMatchObject({
			seconds: 60,
			share_seconds: 0,
			process_seconds: 60,
		});
		expect(judged(h)).toEqual([]);
	});
});

describe("what a row may take", () => {
	/** `nas` of the only row, as stored. */
	const stored = (h: ReturnType<typeof harness>) => {
		const [row] = h.rows<{ nas: string; command: string }>(
			"select nas, command from process_minute",
		);
		return {
			bytes: Buffer.byteLength(row?.nas ?? ""),
			command: row?.command ?? "",
			nas: JSON.parse(row?.nas ?? "[]") as {
				share: string;
				files: { path: string }[];
				more: number;
			}[],
		};
	};
	const reading = (
		h: ReturnType<typeof harness>,
		holds: { share: string; paths: string[] }[],
		command?: string,
	) => {
		h.add({ pid: 100, name: "rsync", command });
		h.minute({
			bytes: { 100: { read: MIB } },
			shares: Object.fromEntries(
				holds.map((s) => [s.share, { readBytes: MIB, dataOps: 1 }]),
			),
			holders: holds.map((s) => ({
				pid: 100,
				share: s.share,
				files: s.paths.map((path) => ({ path })),
			})),
		});
	};
	/** `n` paths of `length` characters. */
	const paths = (n: number, length: number, fill = "d") =>
		Array.from({ length: n }, (_, i) => `/${i}${fill.repeat(length - 2)}`);

	it("leaves out a share whose group's name alone would not fit", () => {
		const long = "s".repeat(1100);
		const h = harness({ shares: ["photos", long] });
		reading(h, [
			{ share: "photos", paths: ["/a"] },
			{ share: long, paths: ["/b"] },
		]);
		const { bytes, nas } = stored(h);
		expect(bytes).toBeLessThanOrEqual(1024);
		expect(nas.map((s) => s.share)).toEqual(["photos"]);
	});

	it("keeps the program and its first argument, never the command line", () => {
		const h = harness();
		h.add({
			pid: 100,
			name: "rsync",
			command: "rsync -a --exclude private /home/user /mnt/neo/backups",
			brief: "rsync /home/user",
		});
		h.minute({ bytes: { 100: { read: MIB } } });
		expect(h.users()).toMatchObject([{ command: "rsync /home/user" }]);
		expect(JSON.stringify(h.users())).not.toContain("private");
	});

	it("cuts a command at 80 characters", () => {
		const h = harness();
		reading(
			h,
			[{ share: "photos", paths: ["/a"] }],
			`rsync ${"é".repeat(500)}`,
		);
		expect([...stored(h).command]).toHaveLength(80);
	});

	it("cuts a command between characters, also where one takes two code units", () => {
		const h = harness();
		const start = "a".repeat(79);
		reading(h, [{ share: "photos", paths: ["/a"] }], `${start}𝄞𝄞`);
		expect(stored(h).command).toBe(`${start}𝄞`);
	});

	it("cuts a path longer than 300 characters in the middle", () => {
		const h = harness();
		const long = `/start/${"𝄞".repeat(150)}${"x".repeat(300)}/end.mov`;
		reading(h, [{ share: "photos", paths: [long] }]);
		const path = stored(h).nas[0]?.files[0]?.path ?? "";
		expect([...path]).toHaveLength(300);
		expect(path.startsWith("/start/")).toBe(true);
		expect(path.endsWith("/end.mov")).toBe(true);
		expect(path).toContain("…");
		// no character is cut in two
		expect(Buffer.from(path, "utf8").toString("utf8")).toBe(path);
	});

	it("keeps nas within 1 KiB and counts the files that do not fit", () => {
		const h = harness();
		reading(h, [{ share: "photos", paths: paths(5, 280) }]);
		const { bytes, nas } = stored(h);
		expect(bytes).toBeLessThanOrEqual(1024);
		expect(nas[0]?.files).toHaveLength(3);
		expect(nas[0]?.more).toBe(2);
	});

	it("measures the KiB in bytes, not characters", () => {
		const h = harness();
		reading(h, [{ share: "photos", paths: paths(5, 200, "ü") }]);
		const { bytes, nas } = stored(h);
		expect(bytes).toBeLessThanOrEqual(1024);
		expect(nas[0]?.files).toHaveLength(2);
		expect(nas[0]?.more).toBe(3);
	});

	it("gives every share its first file before any share its second", () => {
		const h = harness();
		reading(h, [
			{ share: "media", paths: paths(5, 250, "m") },
			{ share: "photos", paths: paths(5, 250, "p") },
		]);
		const { bytes, nas } = stored(h);
		expect(bytes).toBeLessThanOrEqual(1024);
		expect(nas.map((s) => [s.share, s.files.length, s.more])).toEqual([
			["media", 2, 3],
			["photos", 1, 4],
		]);
	});
});

describe("the network", () => {
	it("is the container's when all its processes are one program, the machine's for its qemu", () => {
		const h = harness();
		postgres(h, 2);
		h.containers.set("cccccccccccc", {
			name: "mixed",
			stack: null,
			service: null,
			ownNetwork: true,
		});
		h.add({ pid: 1, name: "nginx", scope: container("cccccccccccc") });
		h.add({ pid: 2, name: "php-fpm", scope: container("cccccccccccc") });
		h.add({
			pid: 3,
			name: "qemu-system-x86",
			scope: { kind: "vm", name: "web-01" },
		});
		h.network.set("container:immich_postgres", { rxBps: 100, txBps: 10 });
		h.network.set("container:mixed", { rxBps: 5000, txBps: 5000 });
		h.network.set("vm:web-01", { rxBps: 200, txBps: 20 });
		h.minute({ bytes: { 1: { read: 1 }, 2: { read: 1 } } });
		expect(
			h.users().map((u) => [u.program, u.net_rx_bytes, u.net_tx_bytes]),
		).toEqual([
			["nginx", 0, 0],
			["php-fpm", 0, 0],
			["postgres", 6000, 600],
			["qemu-system-x86", 12_000, 1200],
		]);
		expect(h.users().at(-1)).toMatchObject({
			app_kind: "vm",
			app: "web-01",
		});
	});
});

describe("the clock", () => {
	const busy = (h: ReturnType<typeof harness>) => {
		h.add({ pid: 1, name: "writer" });
		return { bytes: { 1: { write: 10 } } };
	};
	const run = (h: ReturnType<typeof harness>, l: Look, looks: number) => {
		for (let i = 0; i < looks; i += 1) h.look(l);
	};

	it("set back, writes no minute twice and overwrites none", () => {
		const h = harness();
		const l = busy(h);
		run(h, l, 18);
		h.step(-2 * MINUTE);
		// the same two minutes again, with other numbers, and one more
		run(h, { bytes: { 1: { write: 999 } } }, 19);
		const minutes = h.recorded().map((r) => r.minute);
		expect(minutes).toEqual([...new Set(minutes)]);
		expect(minutes).toEqual([T, T + MINUTE, T + 2 * MINUTE, T + 3 * MINUTE]);
		expect(
			h
				.rows<{ minute: number; write_bytes: number }>(
					"select minute, write_bytes from process_minute order by minute",
				)
				.slice(0, 3)
				.map((r) => r.write_bytes),
		).toEqual([60, 60, 60]);
		expect(h.store.skippedMinutes).toBeGreaterThan(0);
		expect(h.errors).toEqual([]);
	});

	it("set forward, leaves the time in between out", () => {
		const h = harness();
		const l = busy(h);
		run(h, l, 6);
		h.step(3_600_000);
		run(h, l, 7);
		expect(h.recorded().map((r) => r.minute)).toEqual([
			T,
			T + 3_600_000 + MINUTE,
		]);
	});

	it("over the night the clocks are put back, every minute is its own row", () => {
		const zone = process.env.TZ;
		process.env.TZ = "Europe/Berlin";
		cleanup.push(() => {
			if (zone === undefined) delete process.env.TZ;
			else process.env.TZ = zone;
		});
		const h = harness();
		const l = busy(h);
		// 02:58:00 local, two minutes before the clocks go back an hour
		h.step(Date.parse("2026-10-25T00:58:00Z") - T);
		run(h, l, 25);
		const first = Date.parse("2026-10-25T00:58:00Z");
		expect(h.recorded().map((r) => r.minute)).toEqual(
			[0, 1, 2, 3].map((i) => first + i * MINUTE),
		);
		expect(h.recorded().every((r) => r.seconds === 60)).toBe(true);
	});
});

describe("pruning", () => {
	it("removes what is older than 7 days, at the first look and then hourly", () => {
		const h = harness();
		const old = T - 8 * 24 * 3_600_000;
		const insert = h.db.$client.prepare(
			"insert into process_recorded (minute, seconds) values (?, 60)",
		);
		insert.run(old);
		h.look();
		expect(h.recorded().map((r) => r.minute)).not.toContain(old);
		insert.run(old);
		h.look();
		expect(h.recorded().map((r) => r.minute)).toContain(old);
		for (let i = 0; i < 360; i += 1) h.look();
		expect(h.recorded().map((r) => r.minute)).not.toContain(old);
	});

	const YEAR = 365 * 24 * 3_600_000;
	/** `minutes` of looks of 10 s. */
	const run = (h: ReturnType<typeof harness>, minutes: number) => {
		for (let i = 0; i < 6 * minutes; i += 1) h.look();
	};
	const minutes = (h: ReturnType<typeof harness>) =>
		h.recorded().map((r) => r.minute);

	it("a clock far ahead for a moment removes nothing, and its own rows go once it holds again", () => {
		const h = harness();
		run(h, 3);
		h.step(YEAR);
		run(h, 3);
		expect(minutes(h)).toContain(T);
		expect(minutes(h).at(-1)).toBeGreaterThan(T + YEAR);
		h.step(-YEAR);
		run(h, 120);
		expect(minutes(h)).toContain(T);
		expect(minutes(h).at(-1)).toBeLessThan(h.wall());
	});

	it("leaves out the prune after the clock was set, forward or back", () => {
		for (const jump of [YEAR, -YEAR]) {
			const h = harness();
			run(h, 3);
			h.step(jump);
			run(h, 90);
			expect(minutes(h)).toContain(T);
		}
	});

	it("removes old rows on a server that is suspended again and again", () => {
		const h = harness();
		run(h, 1);
		h.db.$client
			.prepare("insert into process_recorded (minute, seconds) values (?, 60)")
			.run(T - 8 * 24 * 3_600_000);
		// asleep for two hours between two hours of the monotonic clock: it looks like a clock that was set
		for (let i = 0; i < 3; i += 1) {
			h.step(2 * 3_600_000);
			run(h, 61);
		}
		expect(minutes(h)).not.toContain(T - 8 * 24 * 3_600_000);
	});

	it("is not held up by a clock corrected by minutes", () => {
		const h = harness();
		run(h, 1);
		const old = T - 8 * 24 * 3_600_000;
		h.db.$client
			.prepare("insert into process_recorded (minute, seconds) values (?, 60)")
			.run(old);
		h.step(5 * MINUTE);
		run(h, 61);
		expect(minutes(h)).not.toContain(old);
	});
});

describe("the TCP traffic of the programs of the host", () => {
	const net = (h: ReturnType<typeof harness>) =>
		h
			.users()
			.map((u) => [u.program, u.net_rx_bytes, u.net_tx_bytes])
			.sort();

	it("is added up over the minute, for a program of the host and of a container on the host's network", () => {
		const h = harness();
		h.containers.set("cccccccccccc", {
			name: "on_host",
			stack: null,
			service: null,
			ownNetwork: false,
			hostNetwork: true,
		});
		h.add({ pid: 1, name: "caddy", scope: unit("neo-caddy.service") });
		h.add({ pid: 2, name: "nginx", scope: container("cccccccccccc") });
		h.minute({
			tcp: { by: { 1: { rx: 1000, tx: 2000 }, 2: { rx: 5, tx: 6 } } },
		});
		expect(net(h)).toEqual([
			["caddy", 6000, 12_000],
			["nginx", 30, 36],
		]);
	});

	it("is not added to what a container's and a machine's totals already hold", () => {
		const h = harness();
		postgres(h, 1);
		h.add({
			pid: 3,
			name: "qemu-system-x86",
			scope: { kind: "vm", name: "web-01" },
		});
		h.network.set("container:immich_postgres", { rxBps: 100, txBps: 0 });
		h.network.set("vm:web-01", { rxBps: 200, txBps: 0 });
		h.minute({
			tcp: { by: { 200: { rx: 1_000_000 }, 3: { rx: 1_000_000 } } },
		});
		expect(net(h)).toEqual([
			["postgres", 6000, 0],
			["qemu-system-x86", 12_000, 0],
		]);
	});

	it("leaves out a look in which some moved bytes could be anybody's", () => {
		const h = harness();
		h.add({ pid: 1, name: "caddy" });
		h.look();
		h.look({ tcp: { by: { 1: { rx: 700 } } } });
		h.look({ tcp: { by: { 1: { rx: 900 } }, partial: true } });
		for (let i = 0; i < 4; i += 1) h.look();
		expect(net(h)).toEqual([["caddy", 700, 0]]);
	});

	it("has a row for the kernel's connection to the NAS in a minute in which it moved more than neod's check does", () => {
		const h = harness();
		h.minute({ tcp: { nfs: { rx: 2 * MIB, tx: 1000 } } });
		expect(h.users()).toEqual([
			expect.objectContaining({
				app_kind: "kernel",
				app: "Kernel",
				service: null,
				program: "NFS client (kernel)",
				processes: 1,
				command: null,
				read_bytes: 0,
				write_bytes: 0,
				net_rx_bytes: 12 * MIB,
				net_tx_bytes: 6000,
				cpu_ms: 0,
				nas: null,
			}),
		]);
		const quiet = harness();
		quiet.minute({ tcp: { nfs: { rx: 300, tx: 300 } } });
		expect(quiet.users()).toEqual([]);
	});
});

describe("a command line that did not come back", () => {
	it("is filed under its app without a command, which comes later", () => {
		const h = harness();
		const node = { pid: 100, name: "node", scope: unit("app.service") };
		h.add({ ...node, pending: true });
		for (let i = 0; i < 6; i += 1) h.look({ bytes: { 100: { read: MIB } } });
		h.add({ ...node, brief: "node /app/server.js" });
		for (let i = 0; i < 7; i += 1) h.look({ bytes: { 100: { read: MIB } } });
		const node100 = { program: "node", app_kind: "service", app: "app" };
		expect(h.users()).toMatchObject([{ ...node100, command: null }]);
		expect(h.users(T + MINUTE)).toMatchObject([
			{ ...node100, command: "node /app/server.js" },
		]);
	});
});

describe("a program that replaced itself", () => {
	it("is filed under what it became, without the command line of before", () => {
		const h = harness();
		h.add({ pid: 100, name: "sh", brief: "sh /entrypoint.sh" });
		h.look({ bytes: { 100: { read: MIB } } });
		h.add({ pid: 100, name: "node", undescribed: true });
		h.look({ bytes: { 100: { read: MIB } } });
		for (let i = 0; i < 5; i += 1) h.look();
		expect(h.users()).toMatchObject([{ program: "node", command: null }]);
	});
});

// Processes that come and go without end, as a second box can say they do, must not fill the memory.
describe("how many processes are remembered", () => {
	it("in one minute is limited: the first to come stay", () => {
		const h = harness({ maxPerMinute: 2 });
		for (const [pid, name] of [
			[1, "first"],
			[2, "second"],
			[3, "third"],
		] as const)
			h.add({ pid, name });
		const all = { 1: { read: MIB }, 2: { read: MIB }, 3: { read: MIB } };
		for (let i = 0; i < 7; i += 1) h.look({ bytes: all });
		expect(h.users().map((u) => [u.program, u.processes])).toEqual([
			["first", 1],
			["second", 1],
		]);
	});

	it.each([
		["for five looks is still known", 5, "early --serve"],
		["for over two minutes is forgotten", 13, null],
	])(
		"goes by the monotonic clock, also after the wall clock was set back: one gone %s",
		(_name, looks, command) => {
			const h = harness();
			h.add({ pid: 1, name: "early" });
			h.look({ bytes: { 1: { read: MIB } } });
			h.step(-3_600_000);
			h.procs.delete(1);
			for (let i = 0; i < looks; i += 1) h.look();
			// back, with nothing to describe it: what is said of it now is what was remembered
			h.add({ pid: 1, name: "early", undescribed: true });
			h.minute({ bytes: { 1: { read: MIB } } });
			h.minute();
			expect(
				h.rows(
					"select command from process_minute where program = 'early' and read_bytes > 0 and minute < ?",
					T - 1_800_000,
				),
			).toContainEqual({ command });
		},
	);

	it("is limited, and the ones seen longest ago go first", () => {
		const h = harness({ maxRemembered: 2 });
		h.add({ pid: 1, name: "early" });
		h.look({ bytes: { 1: { read: MIB } } });
		h.procs.delete(1);
		h.add({ pid: 2, name: "second" });
		h.add({ pid: 3, name: "third" });
		for (let i = 0; i < 5; i += 1)
			h.look({ bytes: { 2: { read: MIB }, 3: { read: MIB } } });
		h.look();
		// nobody knows any more what process 1 was: the two seen since took its place
		expect(h.users().map((u) => u.program)).not.toContain("early");
		expect(h.users().map((u) => u.program)).toEqual(
			expect.arrayContaining(["second", "third"]),
		);
	});
});
