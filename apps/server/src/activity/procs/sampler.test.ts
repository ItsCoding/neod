import type { ContainerRecord, NfsTables } from "@neo/host";
import {
	type HeldFile,
	type MountName,
	NeoError,
	ProcessesOverviewEvent,
	type ProcessScope,
	type ProcFilesResult,
	type ProcSampleResult,
} from "@neo/shared";
import { describe, expect, it } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { historyTop } from "./history-query.js";
import { HistoryStore } from "./history-store.js";
import { eventOf, type OverviewState } from "./overview.js";
import { ProcessRecorder } from "./recorder.js";
import { ProcessSampler, type SamplerTick } from "./sampler.js";
import { RollingWindows } from "./windows.js";

const MIB = 1024 * 1024;
const NAS = "192.168.1.10:/volume1";

interface Fake {
	pid: number;
	name: string;
	start?: number;
	scope?: ProcessScope;
	kernel?: boolean;
	/** Bytes a second, and ticks a second. */
	read?: number;
	write?: number;
	cpu?: number;
	/** Counters now. */
	readBytes: number;
	writeBytes: number;
	ticks: number;
	/** A zombie: it has ended and holds nothing. */
	ended?: boolean;
	/** A file it has open on a share; its position moves with what the process reads. */
	file?: { share: string; path: string; pos: number; more?: number };
}

interface Share {
	name: string;
	device: string | null;
	read: number;
	write: number;
	/** Bytes a second of the server's traffic, and requests a second. */
	rate?: number;
	/** Check requests sent so far. */
	checks?: number;
}

/** A TCP socket `ss` lists, and the process that holds it; none: the kernel's. */
interface Sock {
	inode: number;
	pid?: number;
	/** Bytes a second. */
	rx?: number;
	tx?: number;
	toNas?: boolean;
	received: number;
	sent: number;
}

/** A host that runs while the fake clock does: processes with counters, shares with counters, and what the helper says. */
function world(options: { maxRemembered?: number } = {}) {
	/** The true time (the monotonic clock) and how far the wall clock is off it. */
	let now = 1_700_000_000_000;
	let skew = 0;
	let timers: { at: number; run: () => void; id: number }[] = [];
	let ids = 0;
	const procs: Fake[] = [];
	const shares: Share[] = [];
	const sockets: Sock[] = [];
	/** The addresses `ss` was read with, one entry per listing. */
	const listings: (readonly string[])[] = [];
	const calls: { op: string; args: unknown; at: number }[] = [];
	const state = {
		down: false,
		filesDown: false,
		/** `proc.files` says it did not look at everything, and lists nobody. */
		filesCut: false,
		/** The helper answers with the look it gave last. */
		frozen: false,
		undescribed: false,
		/** Processes whose command line did not come back. */
		pending: new Set<number>(),
		truncated: false,
		containers: [] as ContainerRecord[],
		containerCalls: 0,
		/** Docker never answers, or fails. */
		dockerHangs: false,
		dockerDown: false,
		/** How long the next `proc.sample` calls take. */
		sampleTakes: 0,
		/** `proc.sample` answers only when `answer` is called. */
		held: false,
		answer: () => {},
		tablesDown: false,
		follows: 0,
		releases: 0,
		networkBroken: false,
		errors: [] as unknown[],
		ssDown: false,
		/** `proc.sockets` says it did not look at every process, and finds nothing. */
		socketsCut: false,
		/** `proc.sockets` answers only when `answer` is called. */
		socketsHeld: false,
		network: new Map<string, { rxBps: number; txBps: number }>(),
	};
	let lastSample: ProcSampleResult | null = null;

	const run = (ms: number) => {
		now += ms;
		const seconds = ms / 1000;
		for (const p of procs) {
			p.readBytes += (p.read ?? 0) * seconds;
			p.writeBytes += (p.write ?? 0) * seconds;
			p.ticks += (p.cpu ?? 0) * seconds;
			if (p.file) p.file.pos += (p.read ?? 0) * seconds;
		}
		for (const s of shares) {
			s.read += (s.rate ?? 0) * seconds;
			s.write += 0;
		}
		for (const s of sockets) {
			s.received += (s.rx ?? 0) * seconds;
			s.sent += (s.tx ?? 0) * seconds;
		}
	};

	const tables = (): NfsTables => {
		const mountinfo: string[] = [];
		const mountstats: string[] = [];
		shares.forEach((s, i) => {
			if (s.device === null) return;
			const point = `/mnt/neo/${s.name}`;
			mountinfo.push(
				`${60 + i} 25 ${s.device} / ${point} rw - nfs4 ${NAS}/${s.name} rw,addr=192.168.1.10`,
			);
			mountstats.push(
				`device ${NAS}/${s.name} mounted on ${point} with fstype nfs4 statvers=1.1`,
				`\tbytes:\t0 0 0 0 ${s.read} ${s.write} 0 0`,
				"\tper-op statistics",
				`\tREAD: ${Math.floor(s.read / MIB)} 0 0`,
				`\tFSSTAT: ${1 + (s.checks ?? 0)} 0 0`,
			);
		});
		return {
			mountinfo: `${mountinfo.join("\n")}\n`,
			mountstats: `${mountstats.join("\n")}\n`,
		};
	};

	const sample = (describe: number[]): ProcSampleResult => {
		const details = state.undescribed
			? []
			: procs
					.filter((p) => describe.includes(p.pid))
					.map((p) => ({
						pid: p.pid,
						startTime: p.start ?? 1,
						user: "user",
						command: `${p.name} --serve`,
						brief: p.name,
						scope: p.scope ?? { kind: "host" as const, name: "host" },
						...(state.pending.has(p.pid)
							? { command: "", brief: "", commandPending: true }
							: {}),
					}));
		if (state.frozen && lastSample) return { ...lastSample, details };
		lastSample = {
			sampledAt: now,
			monotonicMs: now - 1_700_000_000_000,
			cpuCount: 4,
			memTotalBytes: 8 * 1024 * MIB,
			totalProcesses: procs.length,
			truncated: state.truncated,
			processes: procs.map((p) => ({
				pid: p.pid,
				startTime: p.start ?? 1,
				ppid: 1,
				name: p.name,
				ticks: Math.round(p.ticks),
				rssBytes: 10 * MIB,
				kernel: p.kernel ?? false,
				faults: 1,
				childFaults: 0,
				ended: p.ended ?? false,
				io: {
					readBytes: Math.round(p.readBytes),
					writeBytes: Math.round(p.writeBytes),
				},
			})),
			details,
		};
		return lastSample;
	};

	const files = (names: string[]): ProcFilesResult => ({
		sampledAt: now,
		shares: names.map((name) => {
			const share = shares.find((s) => s.name === name);
			return {
				name: name as MountName,
				device: share?.device ?? null,
				source: share?.device ? `${NAS}/${name}` : null,
			};
		}),
		holders: procs.flatMap((p) => {
			const share = shares.find((s) => s.name === p.file?.share);
			if (!p.file || !share?.device) return [];
			const held: HeldFile = {
				fd: 3,
				mountPoint: `/mnt/neo/${share.name}`,
				below: p.file.path,
				kind: "file",
				access: "read",
				append: false,
				pos: Math.round(p.file.pos),
				deleted: false,
				source: `${NAS}/${share.name}`,
			};
			return [
				{
					pid: p.pid,
					startTime: p.start ?? 1,
					device: share.device,
					files: [held],
					more: p.file.more ?? 0,
				},
			];
		}),
		fdsRead: 10,
		truncated: state.filesCut,
		...(state.filesCut ? { holders: [] } : {}),
	});

	const sampler = new ProcessSampler({
		helper: {
			call: (async (op: string, args: unknown) => {
				calls.push({ op, args, at: now });
				if (state.down)
					throw new NeoError("UNAVAILABLE", "neo-helper is not running");
				if (op === "proc.sample") {
					// read as the call starts, answered when it ends
					const result = sample((args as { describe: number[] }).describe);
					if (state.sampleTakes > 0) run(state.sampleTakes);
					if (state.held)
						await new Promise<void>((resolve) => {
							state.answer = resolve;
						});
					return result;
				}
				if (op === "proc.sockets") {
					const { inodes } = args as { inodes: number[] };
					if (state.socketsHeld)
						await new Promise<void>((resolve) => {
							state.answer = resolve;
						});
					return {
						found: state.socketsCut
							? []
							: sockets.flatMap((s) => {
									const p = procs.find((x) => x.pid === s.pid);
									return p && inodes.includes(s.inode)
										? [{ inode: s.inode, pid: p.pid, startTime: p.start ?? 1 }]
										: [];
								}),
						truncated: state.socketsCut,
					};
				}
				if (state.filesDown) throw new NeoError("INTERNAL", "no");
				return files((args as { shares: string[] }).shares);
			}) as never,
		},
		clock: () => now + skew,
		monotonic: () => now,
		maxRemembered: options.maxRemembered,
		followNetwork: () => {
			state.follows += 1;
			return () => {
				state.releases += 1;
			};
		},
		timers: {
			setTimeout: (run_, ms) => {
				ids += 1;
				timers.push({ at: now + ms, run: run_, id: ids });
				return ids;
			},
			clearTimeout: (handle) => {
				timers = timers.filter((t) => t.id !== handle);
			},
		},
		shares: () => shares.map((s) => s.name as MountName),
		nfsTables: async () => {
			if (state.tablesDown) throw new Error("no tables");
			return tables();
		},
		tcpSockets: async (nas) => {
			listings.push(nas);
			if (state.ssDown) throw new Error("no ss");
			return {
				sockets: sockets.map((s) => ({
					inode: s.inode,
					received: Math.round(s.received),
					sent: Math.round(s.sent),
					nas: s.toNas === true && nas.includes("192.168.1.10"),
				})),
				truncated: false,
			};
		},
		containers: async () => {
			state.containerCalls += 1;
			if (state.dockerHangs) await new Promise(() => {});
			if (state.dockerDown) throw new Error("no docker");
			return state.containers;
		},
		appNetwork: () => {
			if (state.networkBroken) throw new Error("no network");
			return state.network;
		},
		onError: (error) => void state.errors.push(error),
	});

	const settle = async () => {
		for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
	};
	/** Lets `ms` pass, running every timer that comes due on the way. */
	const advance = async (ms: number) => {
		const end = now + ms;
		await settle();
		for (;;) {
			const next = timers
				.filter((t) => t.at <= end)
				.sort((a, b) => a.at - b.at)[0];
			if (!next) break;
			timers = timers.filter((t) => t !== next);
			// a call that took long leaves timers overdue
			if (next.at > now) run(next.at - now);
			next.run();
			await settle();
		}
		if (end > now) run(end - now);
	};

	const add = (p: Omit<Fake, "readBytes" | "writeBytes" | "ticks">) => {
		const fake = { ...p, readBytes: 0, writeBytes: 0, ticks: 0 };
		procs.push(fake);
		return fake;
	};
	const addShare = (name: string, o: Partial<Share> = {}) => {
		const share = {
			name,
			device: `0:${41 + shares.length}`,
			read: 0,
			write: 0,
			...o,
		};
		shares.push(share);
		return share;
	};
	return {
		sampler,
		state,
		calls,
		procs,
		sockets,
		advance,
		listings,
		addSocket(s: Omit<Sock, "received" | "sent">) {
			const socket = { ...s, received: 0, sent: 0 };
			sockets.push(socket);
			return socket;
		},
		add,
		addShare,
		now: () => now,
		/** The wall clock is set `ms` later (negative: earlier). */
		step: (ms: number) => {
			skew += ms;
		},
		wall: () => now + skew,
		count: (op: string) => calls.filter((c) => c.op === op).length,
		event(view: "processes" | "nas" = "processes") {
			const latest = sampler.latest as OverviewState;
			return ProcessesOverviewEvent.parse(eventOf(latest, view));
		},
		sampled(view: "processes" | "nas" = "processes") {
			const event = this.event(view);
			if (event.kind !== "sample") throw new Error(`got ${event.kind}`);
			return event;
		},
	};
}

const container = (id: string): ProcessScope => ({
	kind: "container",
	name: id,
});
const record = (id: string, o: Partial<ContainerRecord>): ContainerRecord =>
	({
		id: `${id}${"0".repeat(52)}`,
		name: "c",
		stack: null,
		project: null,
		service: null,
		security: { networkMode: "bridge" },
		...o,
	}) as ContainerRecord;

/** Runs a sampler with one watcher, as an open page does. */
async function watched(w: ReturnType<typeof world>) {
	w.sampler.start();
	const stop = w.sampler.watch(() => {});
	await w.advance(0);
	return stop;
}

/** A reader of the share `photos`: the server reads 12 MiB/s, the program reads and moves in one file. */
function reading(w: ReturnType<typeof world>) {
	const photos = w.addShare("photos", { rate: 12 * MIB });
	const immich = w.add({
		pid: 100,
		name: "immich-server",
		scope: container("aaaaaaaaaaaa"),
		read: 12 * MIB,
		file: { share: "photos", path: "/2024/IMG_0412.HEIC", pos: 0 },
	});
	w.state.containers = [
		record("aaaaaaaaaaaa", {
			name: "immich_server",
			project: "immich",
			service: "immich-server",
		}),
	];
	return { photos, immich };
}

describe("how often the helper is asked", () => {
	it("idle: six samples a minute and no look at files, neod's own check included", async () => {
		const w = world();
		const photos = w.addShare("photos");
		w.add({ pid: 1, name: "systemd" });
		w.sampler.start();
		await w.advance(0);
		w.calls.length = 0;
		// the storage service probes once a minute, and the share's counters show it a moment later
		for (let minute = 0; minute < 3; minute += 1) {
			await w.advance(19_999);
			w.sampler.shareChecked("photos" as MountName);
			await w.advance(2);
			photos.checks = minute + 1;
			await w.advance(39_999);
		}
		expect(w.count("proc.sample")).toBe(18);
		expect(w.count("proc.files")).toBe(0);
	});

	it("idle with a share that moves: at most one look at files a tick", async () => {
		const w = world();
		reading(w);
		w.sampler.start();
		await w.advance(10_000);
		w.calls.length = 0;
		await w.advance(60_000);
		expect(w.count("proc.sample")).toBe(6);
		expect(w.count("proc.files")).toBe(6);
	});

	it("watched: twenty samples and ten looks at files a minute, and back to idle afterwards", async () => {
		const w = world();
		w.addShare("photos");
		w.add({ pid: 1, name: "systemd" });
		const stop = await watched(w);
		await w.advance(12_000);
		w.calls.length = 0;
		await w.advance(60_000);
		expect(w.count("proc.sample")).toBe(20);
		expect(w.count("proc.files")).toBe(10);
		stop();
		await w.advance(10_000);
		w.calls.length = 0;
		await w.advance(60_000);
		expect(w.count("proc.sample")).toBe(6);
		expect(w.count("proc.files")).toBe(0);
	});

	it("a page that opens is served at once from the idle looks, and the next look follows soon", async () => {
		const w = world();
		w.add({ pid: 1, name: "systemd" });
		w.sampler.start();
		await w.advance(24_000);
		w.calls.length = 0;
		w.sampler.watch(() => {});
		expect(w.sampler.latest).not.toBeNull();
		await w.advance(0);
		expect(w.count("proc.sample")).toBe(1);
	});

	it("stops", async () => {
		const w = world();
		await watched(w);
		w.sampler.stop();
		w.calls.length = 0;
		await w.advance(60_000);
		expect(w.calls).toEqual([]);
	});
});

describe("what is asked about a process", () => {
	const described = (w: ReturnType<typeof world>) =>
		w.calls
			.filter((c) => c.op === "proc.sample")
			.map((c) => (c.args as { describe: number[] }).describe);

	it("details are asked for once per pid and start time", async () => {
		const w = world();
		w.add({ pid: 1, name: "systemd" });
		w.add({ pid: 2, name: "kthreadd", kernel: true });
		await watched(w);
		await w.advance(9000);
		// nothing is known at the first look; kernel threads are never asked about
		expect(described(w)).toEqual([[], [1], [], []]);
		w.add({ pid: 7, name: "bash" });
		await w.advance(9000);
		expect(described(w).slice(4)).toEqual([[], [7], []]);
		// the same number again, another process
		(w.procs[2] as Fake).start = 99;
		await w.advance(9000);
		expect(described(w).slice(7)).toEqual([[], [7], []]);
	});

	it("is asked again when the answer came without details", async () => {
		const w = world();
		w.add({ pid: 1, name: "systemd" });
		w.state.undescribed = true;
		await watched(w);
		await w.advance(6000);
		expect(described(w)).toEqual([[], [1], [1]]);
		expect(w.sampled().processes[0]?.command).toBe("");
		w.state.undescribed = false;
		await w.advance(6000);
		expect(described(w).slice(3)).toEqual([[1], []]);
		expect(w.sampled().processes[0]?.command).toBe("systemd --serve");
	});

	it("is asked again while the command line did not come back, with user and app known", async () => {
		const w = world();
		w.add({ pid: 1, name: "systemd" });
		w.state.pending.add(1);
		await watched(w);
		await w.advance(6000);
		expect(described(w)).toEqual([[], [1], [1]]);
		expect(w.sampled().processes[0]).toMatchObject({
			user: "user",
			command: "",
		});
		w.state.pending.clear();
		await w.advance(6000);
		expect(described(w).slice(3)).toEqual([[1], []]);
		expect(w.sampled().processes[0]?.command).toBe("systemd --serve");
	});

	it("names containers, and picks up the new name of one that was made again", async () => {
		const w = world();
		w.add({ pid: 5, name: "node", scope: container("aaaaaaaaaaaa") });
		w.state.containers = [
			record("aaaaaaaaaaaa", {
				name: "immich_server",
				project: "immich",
				service: "immich-server",
			}),
		];
		await watched(w);
		await w.advance(6000); // asked at the look that learns the scope, shown from the next
		expect(w.sampled().processes[0]?.app).toEqual({
			kind: "stack",
			name: "immich",
			service: "immich-server",
		});
		const before = w.state.containerCalls;
		await w.advance(24_000);
		expect(w.state.containerCalls).toBe(before);
		// restarted as another container: a new process and a new id, asked for within seconds
		Object.assign(w.procs[0] as Fake, {
			pid: 6,
			start: 50,
			scope: container("bbbbbbbbbbbb"),
		});
		w.state.containers = [record("bbbbbbbbbbbb", { name: "photos-web" })];
		await w.advance(9000);
		expect(w.sampled().processes[0]?.app).toEqual({
			kind: "container",
			name: "photos-web",
			service: null,
		});
	});
});

describe("the numbers of the list", () => {
	it("are rates over the last looks, kernel threads in one row", async () => {
		const w = world();
		w.add({ pid: 2, name: "kthreadd", kernel: true, write: 1000 });
		w.add({ pid: 3, name: "kworker", kernel: true, write: 500, cpu: 2 });
		w.add({ pid: 8, name: "restic", read: 3000, write: 200, cpu: 50 });
		await watched(w);
		expect(w.sampled()).toMatchObject({
			windowMs: 0,
			answer: { state: "no-shares" },
		});
		await w.advance(12_000);
		const out = w.sampled();
		expect(out.windowMs).toBe(6000);
		expect(out.totalProcesses).toBe(3);
		expect(
			out.processes.map((p) => [
				p.name,
				p.app.kind,
				p.readBps,
				p.writeBps,
				p.cpuPct,
				p.rssBytes,
			]),
		).toEqual([
			["restic", "host", 3000, 200, 50, 10 * MIB],
			["Kernel", "kernel", 0, 1500, 2, 20 * MIB],
		]);
	});

	it("a pid that is used again gives no negative rate", async () => {
		const w = world();
		const p = w.add({ pid: 8, name: "cp", read: 5 * MIB });
		await watched(w);
		await w.advance(12_000);
		Object.assign(p, { start: 77, readBytes: 10, read: 0 });
		await w.advance(3000);
		const rate = w.sampled().processes[0]?.readBps ?? -1;
		expect(rate).toBeGreaterThanOrEqual(0);
		// the old one's last half window and the new one's ten bytes
		expect(rate).toBeLessThan(5 * MIB);
	});

	it("a look the helper gives twice is counted once", async () => {
		const w = world();
		w.add({ pid: 8, name: "cp", read: 6000 });
		await watched(w);
		await w.advance(12_000);
		const at = w.sampled().at;
		w.state.frozen = true;
		await w.advance(9000);
		expect(w.sampled()).toMatchObject({ at });
		w.state.frozen = false;
		await w.advance(3000);
		// the next real look covers the whole time, and so do the share numbers beside it
		expect(w.sampled()).toMatchObject({ windowMs: 12_000 });
		expect(w.sampled().processes[0]?.readBps).toBe(6000);
	});

	it("network: the process's own, its app's total, or none", async () => {
		const w = world();
		w.add({ pid: 10, name: "redis", scope: container("aaaaaaaaaaaa") });
		w.add({ pid: 11, name: "postgres", scope: container("bbbbbbbbbbbb") });
		w.add({ pid: 12, name: "postgres", scope: container("bbbbbbbbbbbb") });
		w.add({ pid: 13, name: "caddy", scope: container("cccccccccccc") });
		w.add({
			pid: 14,
			name: "qemu-system-x86",
			scope: { kind: "vm", name: "web-01" },
		});
		w.add({ pid: 15, name: "swtpm", scope: { kind: "vm", name: "web-01" } });
		w.add({
			pid: 16,
			name: "sshd",
			scope: { kind: "unit", name: "ssh.service" },
		});
		w.state.containers = [
			record("aaaaaaaaaaaa", { name: "redis" }),
			record("bbbbbbbbbbbb", { name: "db" }),
			record("cccccccccccc", {
				name: "proxy",
				security: { networkMode: "host" } as ContainerRecord["security"],
			}),
		];
		for (const name of ["redis", "db", "proxy"])
			w.state.network.set(`container:${name}`, { rxBps: 10, txBps: 20 });
		w.state.network.set("vm:web-01", { rxBps: 30, txBps: 40 });
		await watched(w);
		await w.advance(6000);
		const out = w.sampled();
		const net = (pid: number) => {
			const row = out.processes.find((p) => p.pid === pid);
			return [
				row?.net?.basis ?? null,
				row?.net?.rxBps ?? null,
				row?.netSharedWith,
			];
		};
		expect([10, 11, 12, 13, 14, 15, 16].map(net)).toEqual([
			["own", 10, 0],
			["app", 10, 1],
			["app", 10, 1],
			[null, null, 0],
			["own", 30, 0],
			[null, null, 0],
			[null, null, 0],
		]);
		expect(out.processes.find((p) => p.pid === 16)?.app).toEqual({
			kind: "service",
			name: "ssh",
			service: null,
		});
	});
});

describe("the NAS", () => {
	it("names the reader likely, with its file, and lists the holders in the nas view", async () => {
		const w = world();
		reading(w);
		w.add({ pid: 1, name: "systemd" });
		await watched(w);
		expect(w.sampled().answer.state).toBe("first-look");
		await w.advance(15_000);
		const out = w.sampled("nas");
		expect(out.answer).toMatchObject({
			state: "data",
			share: "photos",
			direction: "read",
			rateBps: 12 * MIB,
			who: { certainty: "likely", names: ["immich-server"], more: 0 },
			why: "moved",
			file: "/2024/IMG_0412.HEIC",
		});
		expect(out.processes.map((p) => p.pid)).toEqual([100]);
		expect(out.processes[0]?.nas).toEqual([
			{
				share: "photos",
				certainty: "likely",
				folders: false,
				more: 0,
				files: [
					{
						path: "/2024/IMG_0412.HEIC",
						place: "share",
						inside: null,
						kind: "file",
						movedBytes: 72 * MIB,
						deleted: false,
					},
				],
			},
		]);
		expect(out.shares[0]).toMatchObject({
			share: "photos",
			members: ["photos"],
			mounted: true,
			readBps: 12 * MIB,
			judgement: { named: "likely" },
		});
		expect(out.shares[0]?.judgement.holders[0]?.key).toBe(
			out.processes[0]?.program,
		);
		expect(w.sampled().processes).toHaveLength(2);
		// no source of a mount leaves the server
		expect(JSON.stringify(out)).not.toContain(NAS);
	});

	it("a process nobody has described yet may belong to the holder's program: that one is not likely", async () => {
		const w = world();
		reading(w);
		await watched(w);
		await w.advance(15_000);
		expect(w.sampled().answer.who).toMatchObject({ certainty: "likely" });
		// a second immich-server, holding nothing, that read more than the share moved
		w.add({
			pid: 101,
			name: "immich-server",
			scope: container("aaaaaaaaaaaa"),
			read: 60 * MIB,
		});
		await w.advance(3000);
		expect(w.sampled().answer.who).toMatchObject({ certainty: "possible" });
	});

	it("shares of one file system on the NAS are counted once", async () => {
		const w = world();
		w.addShare("media", { device: "0:41", rate: 3 * MIB });
		w.addShare("photos", { device: "0:41", rate: 3 * MIB });
		await watched(w);
		await w.advance(9000);
		const out = w.sampled();
		expect(out.shares.map((s) => [s.share, s.members, s.readBps])).toEqual([
			["media, photos", ["media", "photos"], 3 * MIB],
		]);
		expect(out.answer).toMatchObject({ rateBps: 3 * MIB, moreShares: 0 });
	});

	it("a helper that is down keeps the list as stale, the shares go on, and no program is named", async () => {
		const w = world();
		reading(w);
		await watched(w);
		await w.advance(15_000);
		w.state.down = true;
		await w.advance(12_000);
		const out = w.sampled();
		expect(out.stale).toBe(true);
		expect(out.processes.map((p) => p.pid)).toEqual([100]);
		expect(out.processes[0]?.readBps).toBe(12 * MIB);
		expect(out.answer).toMatchObject({
			state: "data",
			rateBps: 12 * MIB,
			who: null,
			why: "no-list",
		});
		expect(out.shares[0]?.judgement).toMatchObject({
			named: "nobody",
			reason: "partial-list",
			holders: [],
		});

		w.state.down = false;
		await w.advance(3000);
		// the bytes since the last good look cover more time than the share's: it counts as no look before
		const back = w.sampled();
		expect(back.stale).toBe(false);
		expect(back.processes[0]?.readBps).toBe(0);
		expect(back.processes[0]?.nas[0]?.files[0]?.movedBytes).toBeNull();
		expect(back.answer.who?.certainty).not.toBe("likely");
		// the look before has left the span: named again
		await w.advance(48_000);
		expect(w.sampled().answer.who).toMatchObject({ certainty: "likely" });
	});

	it("a helper that never answered is unavailable, with the shares", async () => {
		const w = world();
		reading(w);
		w.state.down = true;
		await watched(w);
		await w.advance(6000);
		expect(w.event()).toMatchObject({
			kind: "unavailable",
			message: "neo-helper is not running",
			answer: { state: "data", why: "no-list" },
			shares: [{ share: "photos" }],
		});
	});

	it("when only the open files cannot be read, the list is current and the look partial", async () => {
		const w = world();
		reading(w);
		w.state.filesDown = true;
		await watched(w);
		await w.advance(15_000);
		const out = w.sampled();
		expect(out.stale).toBe(false);
		expect(out.answer).toMatchObject({ who: null, why: "partial-list" });
	});

	it("after a truncated look nobody is likely, until it has left the span", async () => {
		const w = world();
		reading(w);
		await watched(w);
		await w.advance(15_000);
		w.state.truncated = true;
		await w.advance(3000);
		w.state.truncated = false;
		await w.advance(3000);
		expect(w.sampled().answer.who).toMatchObject({ certainty: "possible" });
		await w.advance(48_000);
		expect(w.sampled().answer.who).toMatchObject({ certainty: "likely" });
	});

	it("a holder with more files than are listed, the last listed a regular one, leaves nobody likely", async () => {
		const w = world();
		const { immich } = reading(w);
		(immich.file as NonNullable<Fake["file"]>).more = 1;
		await watched(w);
		await w.advance(15_000);
		expect(w.sampled().answer.who).toMatchObject({ certainty: "possible" });
		expect(w.sampled().processes[0]?.nas[0]?.more).toBe(1);
	});
});

describe("what the recorder gets", () => {
	it("a tick for every look after the first, with its changes, share numbers, files and probes", async () => {
		const w = world();
		reading(w);
		const ticks: SamplerTick[] = [];
		w.sampler.onTick((tick) => ticks.push(tick));
		w.sampler.start();
		await w.advance(10_001);
		w.sampler.shareChecked("photos" as MountName);
		await w.advance(9999);
		expect(ticks).toHaveLength(2);
		const [, last] = ticks as [SamplerTick, SamplerTick];
		expect(last.entry.at - last.entry.from).toBe(10_000);
		expect(last.entry.shares.get("photos")?.readBytes).toBe(120 * MIB);
		expect(last.entry.changes?.[0]?.readBytes).toBe(120 * MIB);
		expect(last.entry.files?.holders[0]?.share).toBe("photos");
		expect(last.probes.map((p) => p.share)).toEqual(["photos"]);
		expect(last.identify(100, 1)).toMatchObject({
			name: "immich-server",
			app: { kind: "stack", name: "immich" },
		});
		expect(last.details(100, 1)?.command).toBe("immich-server --serve");
		expect(last.network).toBe(w.state.network);
	});
});

const app = (w: ReturnType<typeof world>, pid = 100) =>
	w.sampled().processes.find((p) => p.pid === pid)?.app;
const reader = (w: ReturnType<typeof world>) =>
	w.sampled().processes.find((p) => p.pid === 100);

describe("a program that replaced itself", () => {
	it("is described again: its number and start time are the old ones", async () => {
		const w = world();
		const program = w.add({ pid: 100, name: "sh" });
		await watched(w);
		await w.advance(12_000);
		expect(reader(w)?.command).toBe("sh --serve");
		// `exec`
		program.name = "node";
		await w.advance(12_000);
		expect(reader(w)).toMatchObject({ name: "node", command: "node --serve" });
	});
});

describe("Docker never holds a look up", () => {
	it("looks keep their pace while Docker does not answer, and it is asked one at a time", async () => {
		const w = world();
		reading(w);
		w.state.dockerHangs = true;
		await watched(w);
		await w.advance(3000);
		w.calls.length = 0;
		await w.advance(60_000);
		expect(w.count("proc.sample")).toBe(20);
		expect(w.state.containerCalls).toBe(1);
		// not known yet: shown by its id
		expect(app(w)).toEqual({
			kind: "container",
			name: "aaaaaaaaaaaa",
			service: null,
		});
		expect(w.sampled().answer.who).toMatchObject({ certainty: "likely" });
	});

	it("a name Docker did not give is asked for again, seconds later while watched", async () => {
		const w = world();
		reading(w);
		w.state.dockerDown = true;
		await watched(w);
		await w.advance(9000);
		// not once per look
		expect(w.state.containerCalls).toBeLessThanOrEqual(2);
		w.state.dockerDown = false;
		await w.advance(9000);
		expect(app(w)).toMatchObject({ kind: "stack", name: "immich" });
		const asked = w.state.containerCalls;
		await w.advance(12_000);
		expect(w.state.containerCalls).toBe(asked);
	});

	it("idle, a known name is not asked for again, and an unknown one twice a minute at most", async () => {
		const w = world();
		reading(w);
		w.sampler.start();
		await w.advance(3_600_000);
		expect(w.state.containerCalls).toBe(1);
		w.add({ pid: 300, name: "sh", scope: container("dddddddddddd") });
		w.state.containerCalls = 0;
		await w.advance(600_000);
		expect(w.state.containerCalls).toBeLessThanOrEqual(20);
		expect(w.state.containerCalls).toBeGreaterThanOrEqual(10);
	});

	it("idle, an id that shows up right after a request is asked for at once, not half a minute later", async () => {
		const w = world();
		reading(w);
		let tick: SamplerTick | undefined;
		w.sampler.onTick((t) => {
			tick = t;
		});
		w.sampler.start();
		// seen at 0 s, described at 10 s, and Docker asked then
		await w.advance(10_001);
		expect(w.state.containerCalls).toBe(1);
		// a short job: seen at 20 s, described at 30 s, 20 s after the request before
		w.add({ pid: 300, name: "sh", scope: container("dddddddddddd") });
		w.state.containers = [
			...w.state.containers,
			record("dddddddddddd", { name: "job" }),
		];
		await w.advance(20_000);
		expect(w.state.containerCalls).toBe(2);
		expect(tick?.identify(300, 1).app.name).toBe("job");
	});

	it("idle, a running container keeps its name, and one that is gone keeps it as long as the minute looks back", async () => {
		const w = world();
		const { immich } = reading(w);
		let tick: SamplerTick | undefined;
		w.sampler.onTick((t) => {
			tick = t;
		});
		w.sampler.start();
		await w.advance(300_000);
		expect(w.state.containerCalls).toBe(1);
		expect(tick?.container("aaaaaaaaaaaa")).toEqual({
			name: "immich_server",
			stack: "immich",
			service: "immich-server",
			ownNetwork: true,
			hostNetwork: false,
		});
		w.procs.splice(w.procs.indexOf(immich), 1);
		await w.advance(60_000);
		expect(tick?.container("aaaaaaaaaaaa")?.name).toBe("immich_server");
	});
});

describe("when the helper or the server is slow", () => {
	it("one slow look is no gap: the reader stays likely, and both numbers cover the same time", async () => {
		const w = world();
		reading(w);
		const ticks: SamplerTick[] = [];
		w.sampler.onTick((tick) => ticks.push(tick));
		await watched(w);
		await w.advance(30_000);
		w.state.sampleTakes = 2000;
		await w.advance(3000);
		w.state.sampleTakes = 0;
		for (let i = 0; i < 4; i += 1) {
			await w.advance(1500);
			expect(w.sampled().answer.who).toMatchObject({ certainty: "likely" });
			expect(reader(w)?.readBps).toBeCloseTo(12 * MIB, -5);
			expect(reader(w)?.nas[0]?.files[0]?.movedBytes).not.toBeNull();
		}
		for (const { entry } of ticks)
			expect(entry.procMs).toBe(entry.at - entry.from);
	});

	it("a look as long as a gap: nothing is averaged over it", async () => {
		const w = world();
		reading(w);
		await watched(w);
		await w.advance(30_000);
		w.state.sampleTakes = 30_000;
		await w.advance(3000);
		w.state.sampleTakes = 0;
		// the look that follows at once covers the whole half minute
		await w.advance(0);
		expect(reader(w)?.readBps).toBe(0);
		expect(w.sampled().shares[0]?.readBps).toBe(0);
		expect(w.sampled().answer.who?.certainty).not.toBe("likely");
		await w.advance(3000);
		expect(reader(w)?.readBps).toBe(12 * MIB);
		expect(w.sampled().shares[0]?.readBps).toBe(12 * MIB);
	});

	it("after one failed look the rates are 0 for one look, not diluted", async () => {
		const w = world();
		reading(w);
		await watched(w);
		// the files were looked at right now: young enough to be compared with, but for the gap
		await w.advance(33_000);
		w.state.down = true;
		await w.advance(3000);
		w.state.down = false;
		await w.advance(3000);
		expect(reader(w)?.readBps).toBe(0);
		// nor is a position compared with one from before the failed look
		expect(reader(w)?.nas[0]?.files[0]?.movedBytes).toBeNull();
		expect(w.sampled().shares[0]?.readBps).toBe(12 * MIB);
		await w.advance(3000);
		expect(reader(w)?.readBps).toBe(12 * MIB);
	});

	it("unreadable NFS tables once: the share's rate is never counted over too short a time", async () => {
		const w = world();
		reading(w);
		await watched(w);
		await w.advance(30_000);
		w.state.tablesDown = true;
		await w.advance(3000);
		w.state.tablesDown = false;
		const rates: number[] = [];
		for (let i = 0; i < 4; i += 1) {
			await w.advance(3000);
			rates.push(w.sampled().shares[0]?.readBps ?? -1);
		}
		expect(rates).toEqual([12 * MIB, 12 * MIB, 12 * MIB, 12 * MIB]);
	});

	it("unreadable NFS tables for a while: the answer has not looked, it does not call the NAS idle", async () => {
		const w = world();
		reading(w);
		await watched(w);
		await w.advance(30_000);
		w.state.tablesDown = true;
		await w.advance(15_000);
		expect(w.sampled().answer.state).toBe("first-look");
		w.state.tablesDown = false;
		await w.advance(6000);
		expect(w.sampled().answer.state).toBe("data");
	});

	it("NFS tables unreadable since the start: the answer does not know, it does not say no share is set up", async () => {
		const w = world();
		reading(w);
		w.state.tablesDown = true;
		await watched(w);
		await w.advance(15_000);
		expect(w.sampled().answer.state).toBe("first-look");
		w.state.tablesDown = false;
		await w.advance(6000);
		expect(w.sampled().answer.state).toBe("data");
	});

	it("tables that were read and list no share: no share is set up, also while they cannot be read later", async () => {
		const w = world();
		await watched(w);
		await w.advance(3000);
		expect(w.sampled().answer.state).toBe("no-shares");
		w.state.tablesDown = true;
		await w.advance(15_000);
		expect(w.sampled().answer.state).toBe("no-shares");
	});

	it("a wall clock set back an hour changes nothing but the time shown", async () => {
		const w = world();
		const { photos, immich } = reading(w);
		let tick: SamplerTick | undefined;
		w.sampler.onTick((t) => {
			tick = t;
		});
		await watched(w);
		await w.advance(30_000);
		// the transfer ends, then the clock is set back
		Object.assign(immich, { read: 0, file: undefined });
		photos.rate = 0;
		w.step(-3_600_000);
		w.calls.length = 0;
		await w.advance(60_000);
		expect(w.count("proc.sample")).toBe(20);
		expect(w.sampled()).toMatchObject({
			windowMs: 6000,
			answer: { state: "idle" },
		});
		expect(reader(w)?.readBps).toBe(0);
		expect(w.sampled().at).toBe(w.wall());
		// the recorder's minute comes from this one; the entry's times are monotonic
		expect(tick?.at).toBe(w.wall());
		expect(tick?.entry.at).toBe(w.now());
	});
});

describe("how long a name is kept", () => {
	/** A job in a container that reads for half a minute and is gone, container and all. */
	async function job(w: ReturnType<typeof world>) {
		const minute = new RollingWindows(60_000);
		const ticks: SamplerTick[] = [];
		w.sampler.onTick((tick) => {
			minute.add(tick.entry);
			ticks.push(tick);
		});
		w.addShare("photos", { rate: 5 * MIB });
		w.add({ pid: 1, name: "nginx", scope: container("ffffffffffff") });
		w.add({
			pid: 50,
			name: "restic",
			scope: container("aaaaaaaaaaaa"),
			read: 5 * MIB,
			file: { share: "photos", path: "/x", pos: 0 },
		});
		w.state.containers = [record("aaaaaaaaaaaa", { name: "nightly-backup" })];
		await watched(w);
		await w.advance(30_000);
		w.procs.pop();
		w.state.containers = [];
		return { minute, last: () => ticks.at(-1) as SamplerTick };
	}

	it("a process and its container stay named as long as the minute looks back", async () => {
		const w = world();
		const { minute, last } = await job(w);
		await w.advance(90_000);
		const tick = last();
		expect(tick.identify(50, 1)).toMatchObject({
			name: "restic",
			app: { kind: "container", name: "nightly-backup" },
		});
		const read = minute.read(tick.groups, tick.identify);
		expect([...(read?.files.get("photos")?.keys() ?? [])]).toEqual([
			JSON.stringify(["container", "nightly-backup", null, "restic"]),
		]);
	});

	it("and is let go of after two minutes", async () => {
		const w = world();
		const { last } = await job(w);
		await w.advance(150_000);
		expect(last().identify(50, 1).name).toBe("process 50");
		expect(last().details(50, 1)).toBeUndefined();
		w.state.containerCalls = 0;
		w.add({ pid: 51, name: "sh", scope: container("aaaaaaaaaaaa") });
		await w.advance(9000);
		// its name is gone too: asked again
		expect(w.state.containerCalls).toBeGreaterThan(0);
	});

	it("only so many ended ones are remembered, and never fewer than run", async () => {
		const w = world({ maxRemembered: 3 });
		let tick: SamplerTick | undefined;
		w.sampler.onTick((t) => {
			tick = t;
		});
		for (const pid of [1, 2, 3, 4, 5]) w.add({ pid, name: `p${pid}` });
		await watched(w);
		await w.advance(6000);
		for (const pid of [1, 2, 3, 4, 5])
			expect(tick?.identify(pid, 1).name).toBe(`p${pid}`);
		w.procs.splice(0, 2);
		await w.advance(3000);
		expect(tick?.identify(1, 1).name).toBe("process 1");
		expect(tick?.identify(3, 1).name).toBe("p3");
	});
});

describe("stopping", () => {
	it("a look that is still out when the sampler stops reaches nobody and asks for nothing more", async () => {
		const w = world();
		reading(w);
		let heard = 0;
		w.sampler.onTick(() => {
			heard += 1;
		});
		w.sampler.start();
		w.sampler.watch(() => {
			heard += 1;
		});
		await w.advance(6000);
		w.state.held = true;
		await w.advance(3000);
		const before = heard;
		w.calls.length = 0;
		w.sampler.stop();
		// nor is the last state handed to one who asks now
		expect(w.sampler.latest).toBeNull();
		w.state.held = false;
		w.state.answer();
		await w.advance(60_000);
		expect(heard).toBe(before);
		expect(w.calls).toEqual([]);
	});
});

describe("the Activity app is followed while somebody watches", () => {
	it("once for several watchers, and let go of exactly once", async () => {
		const w = world();
		w.sampler.start();
		await w.advance(30_000);
		expect([w.state.follows, w.state.releases]).toEqual([0, 0]);
		const one = w.sampler.watch(() => {});
		const two = w.sampler.watch(() => {});
		expect([w.state.follows, w.state.releases]).toEqual([1, 0]);
		one();
		one();
		expect([w.state.follows, w.state.releases]).toEqual([1, 0]);
		two();
		two();
		expect([w.state.follows, w.state.releases]).toEqual([1, 1]);
		const three = w.sampler.watch(() => {});
		w.sampler.stop();
		three();
		expect([w.state.follows, w.state.releases]).toEqual([2, 2]);
	});
});

describe("which look at the files is compared with which", () => {
	const lastHolder = (ticks: SamplerTick[]) =>
		ticks.at(-1)?.entry.files?.holders[0];

	it("one long before the last movement is not", async () => {
		const w = world();
		const { photos, immich } = reading(w);
		const ticks: SamplerTick[] = [];
		w.sampler.onTick((tick) => ticks.push(tick));
		w.sampler.start();
		await w.advance(30_000);
		expect(lastHolder(ticks)?.seen.size).toBe(1);
		photos.rate = 0;
		immich.read = 0;
		await w.advance(60_000);
		photos.rate = 12 * MIB;
		immich.read = 12 * MIB;
		await w.advance(10_000);
		expect(lastHolder(ticks)?.seen.size).toBe(0);
		expect(lastHolder(ticks)?.moved.map((m) => m.movedBytes)).toEqual([0]);
	});

	it("one that could not list every file says nothing about a file that shows up", async () => {
		const w = world();
		const { immich } = reading(w);
		const file = immich.file as NonNullable<Fake["file"]>;
		file.more = 1;
		await watched(w);
		await w.advance(12_000);
		Object.assign(file, { path: "/b.jpg", more: 0 });
		await w.advance(6000);
		expect(reader(w)?.nas[0]?.files[0]).toMatchObject({
			path: "/b.jpg",
			movedBytes: null,
		});
	});

	it("nor one that did not scan the share yet", async () => {
		const w = world();
		reading(w);
		const media = w.addShare("media", { device: null });
		const rsync = w.add({
			pid: 200,
			name: "rsync",
			file: { share: "media", path: "/film.mkv", pos: 500 * MIB },
		});
		await watched(w);
		await w.advance(15_000);
		// mounted now, with a program already deep in a file there
		media.device = "0:77";
		const files = () =>
			w.sampled().processes.find((p) => p.pid === rsync.pid)?.nas[0]?.files[0];
		for (let i = 0; i < 6 && !files(); i += 1) await w.advance(3000);
		expect(files()).toMatchObject({ path: "/film.mkv", movedBytes: null });
	});

	it("holders of a look that is old are not shown as holding", async () => {
		const w = world();
		reading(w);
		await watched(w);
		await w.advance(15_000);
		expect(reader(w)?.nas).toHaveLength(1);
		w.state.filesDown = true;
		await w.advance(18_000);
		expect(reader(w)?.nas).toEqual([]);
	});
});

describe("when something goes wrong in a look", () => {
	it.each(["filesDown", "tablesDown"] as const)(
		"%s: the look is recorded as failed",
		async (broken) => {
			const w = world();
			w.addShare("photos");
			const ticks: SamplerTick[] = [];
			w.sampler.onTick((tick) => ticks.push(tick));
			await watched(w);
			await w.advance(12_000);
			expect(ticks.some((t) => t.entry.failed)).toBe(false);
			w.state[broken] = true;
			await w.advance(6000);
			expect(ticks.at(-1)?.entry.failed || ticks.at(-2)?.entry.failed).toBe(
				true,
			);
		},
	);

	it("a listener that throws takes nothing from the others", async () => {
		const w = world();
		let heard = 0;
		w.sampler.onTick(() => {
			throw new Error("a recorder");
		});
		w.sampler.onTick(() => {
			heard += 1;
		});
		w.sampler.start();
		await w.advance(30_000);
		expect(heard).toBe(3);
		expect(w.state.errors).toHaveLength(3);
	});

	it("a look that throws does not end the loop", async () => {
		const w = world();
		w.add({ pid: 1, name: "systemd" });
		await watched(w);
		w.state.networkBroken = true;
		await w.advance(9000);
		expect(w.state.errors.length).toBeGreaterThan(0);
		w.state.networkBroken = false;
		w.calls.length = 0;
		await w.advance(9000);
		expect(w.count("proc.sample")).toBe(3);
	});

	it("a listener that stops the sampler is the last one told", async () => {
		const w = world();
		let heard = 0;
		w.sampler.onTick(() => w.sampler.stop());
		w.sampler.watch(() => {
			heard += 1;
		});
		w.sampler.start();
		await w.advance(30_000);
		expect(heard).toBe(1);
	});
});

describe("TCP of the programs in the host's network", () => {
	const KIB = 1024;
	const row = (w: ReturnType<typeof world>, pid: number) =>
		w.sampled().processes.find((p) => p.pid === pid);
	/** `caddy` and `sshd` on the host: one socket each. */
	const served = (w: ReturnType<typeof world>) => {
		w.add({
			pid: 100,
			name: "caddy",
			scope: { kind: "unit", name: "neo-caddy.service" },
		});
		w.add({
			pid: 101,
			name: "sshd",
			scope: { kind: "unit", name: "ssh.service" },
		});
		w.addSocket({ inode: 5, pid: 100, rx: 200 * KIB, tx: 100 * KIB });
		w.addSocket({ inode: 6, pid: 101, tx: 2 * KIB });
	};

	it("is a rate per process, marked tcp; ss at every look, each socket asked about once", async () => {
		const w = world();
		served(w);
		await watched(w);
		await w.advance(30_000);
		expect(row(w, 100)?.net).toEqual({
			rxBps: 200 * KIB,
			txBps: 100 * KIB,
			basis: "tcp",
		});
		// too little to ask for by itself: it was asked about with the other
		expect(row(w, 101)?.net).toEqual({
			rxBps: 0,
			txBps: 2 * KIB,
			basis: "tcp",
		});
		expect(w.listings).toHaveLength(w.count("proc.sample"));
		expect(w.listings[0]).toEqual([]);
		expect(w.count("proc.sockets")).toBe(1);
	});

	// The question of the sockets can take seconds: a computer that was lost meanwhile gets none of its old list back.
	it("brings nothing when the sampler is reset while the sockets are asked about", async () => {
		const w = world();
		served(w);
		w.state.socketsHeld = true;
		w.sampler.start();
		let told = 0;
		w.sampler.watch(() => {
			told += 1;
		});
		await w.advance(30_000);
		expect(w.count("proc.sockets")).toBe(1);
		const before = told;
		w.sampler.reset();
		const release = w.state.answer;
		w.state.socketsHeld = false;
		// no look after the reset gets an answer: whatever is told now is of the look before it
		w.state.held = true;
		release();
		await w.advance(0);
		expect(w.sampler.latest).toBeNull();
		expect(told).toBe(before);
	});

	it("idle: listed every 10 s for the history, and the helper is not asked about quiet sockets", async () => {
		const w = world();
		w.add({ pid: 101, name: "sshd" });
		w.addSocket({ inode: 6, pid: 101, tx: 2 * KIB });
		w.sampler.start();
		await w.advance(60_000);
		expect(w.listings).toHaveLength(7);
		expect(w.count("proc.sockets")).toBe(0);
	});

	it("is read with the addresses of the NAS, and what goes there with no process is the kernel's row", async () => {
		const w = world();
		w.addShare("photos", { rate: 12 * MIB });
		w.add({ pid: 1, name: "systemd" });
		w.addSocket({ inode: 9, toNas: true, rx: 12 * MIB, tx: 100 * KIB });
		await watched(w);
		await w.advance(12_000);
		expect(w.listings.at(-1)).toEqual(["192.168.1.10"]);
		expect(row(w, 0)).toEqual({
			pid: 0,
			startTime: 0,
			name: "NFS client (kernel)",
			program: "nfs-client",
			command: "",
			user: "",
			app: { kind: "kernel", name: "Kernel", service: null },
			kernel: true,
			cpuPct: 0,
			rssBytes: 0,
			readBps: 0,
			writeBps: 0,
			net: { rxBps: 12 * MIB, txBps: 100 * KIB, basis: "tcp" },
			netSharedWith: 0,
			nas: [],
		});
		expect(w.sampled().totalProcesses).toBe(1);
		expect(w.sampled("nas").processes.map((p) => p.pid)).not.toContain(0);
	});

	it("leaves containers and machines their exact totals, and gives a container on the host's network its own programs'", async () => {
		const w = world();
		const on = (id: string, pid: number, name: string) => {
			w.add({ pid, name, scope: container(id) });
			w.addSocket({ inode: pid, pid, rx: 100 * KIB });
		};
		on("aaaaaaaaaaaa", 100, "own");
		on("bbbbbbbbbbbb", 101, "onhost");
		on("cccccccccccc", 102, "joined");
		w.add({
			pid: 103,
			name: "qemu-system-x86",
			scope: { kind: "vm", name: "web-01" },
		});
		w.addSocket({ inode: 103, pid: 103, rx: 100 * KIB });
		w.state.containers = [
			record("aaaaaaaaaaaa", { name: "own" }),
			record("bbbbbbbbbbbb", {
				name: "onhost",
				security: { networkMode: "host" },
			} as Partial<ContainerRecord>),
			record("cccccccccccc", {
				name: "joined",
				security: { networkMode: "container:abc" },
			} as Partial<ContainerRecord>),
		];
		w.state.network = new Map([
			["container:own", { rxBps: 7, txBps: 8 }],
			["vm:web-01", { rxBps: 9, txBps: 10 }],
		]);
		await watched(w);
		await w.advance(30_000);
		expect(row(w, 100)?.net).toEqual({ rxBps: 7, txBps: 8, basis: "own" });
		expect(row(w, 101)?.net).toEqual({
			rxBps: 100 * KIB,
			txBps: 0,
			basis: "tcp",
		});
		// its sockets are in another container's network: nothing is known of them here
		expect(row(w, 102)?.net).toBeNull();
		expect(row(w, 103)?.net).toEqual({ rxBps: 9, txBps: 10, basis: "own" });
	});

	it("gives no program a number while some moved bytes could be anybody's", async () => {
		const w = world();
		served(w);
		await watched(w);
		await w.advance(30_000);
		w.state.socketsCut = true;
		w.addSocket({ inode: 7, pid: 101, rx: 300 * KIB });
		await w.advance(3000);
		expect(row(w, 100)?.net).toBeNull();
		expect(row(w, 101)?.net).toBeNull();
		w.state.socketsCut = false;
		const asked = w.count("proc.sockets");
		// after a cut answer the helper is left alone for a minute
		await w.advance(30_000);
		expect(w.count("proc.sockets")).toBe(asked);
		await w.advance(36_000);
		expect(row(w, 101)?.net).toMatchObject({ rxBps: 300 * KIB, basis: "tcp" });
	});

	it("asks again whose a socket is when its process has ended", async () => {
		const w = world();
		served(w);
		await watched(w);
		await w.advance(30_000);
		const parent = w.procs.find((p) => p.pid === 100);
		if (!parent) throw new Error("no caddy");
		// a zombie now; the child it left has the socket
		parent.ended = true;
		w.add({ pid: 102, name: "caddy-child" });
		const held = w.sockets.find((x) => x.inode === 5);
		if (held) held.pid = 102;
		await w.advance(12_000);
		expect(w.count("proc.sockets")).toBe(2);
		expect(row(w, 102)?.net).toMatchObject({ rxBps: 200 * KIB, basis: "tcp" });
	});

	it("keeps whose a socket is while a cut list of processes leaves that one out", async () => {
		const w = world();
		served(w);
		await watched(w);
		await w.advance(30_000);
		w.state.truncated = true;
		w.procs.splice(
			w.procs.findIndex((p) => p.pid === 100),
			1,
		);
		await w.advance(12_000);
		expect(w.count("proc.sockets")).toBe(1);
	});

	it("goes on without ss, says so once, and counts again when it is back", async () => {
		const w = world();
		served(w);
		w.state.ssDown = true;
		await watched(w);
		await w.advance(12_000);
		expect(row(w, 100)).toMatchObject({ net: null });
		expect(w.sampled().stale).toBe(false);
		expect(w.state.errors).toHaveLength(1);
		w.state.ssDown = false;
		await w.advance(12_000);
		expect(row(w, 100)?.net).toMatchObject({ rxBps: 200 * KIB, basis: "tcp" });
		w.state.ssDown = true;
		await w.advance(6000);
		expect(w.state.errors).toHaveLength(2);
	});

	it("asks the helper nothing about sockets when the processes could not be read", async () => {
		const w = world();
		served(w);
		w.state.down = true;
		await watched(w);
		await w.advance(12_000);
		expect(w.count("proc.sockets")).toBe(0);
	});
});

// the whole way from the helper's answers to the history's: what was not seen is never "nobody"
describe("what the history says of a share read all the time", () => {
	it.each([
		[
			"neod saw everything",
			undefined,
			{ processSeconds: true, unknown: false },
		],
		[
			"the helper does not answer",
			"down",
			{ processSeconds: false, unknown: true },
		],
		[
			"every look at the files is cut",
			"filesCut",
			{ processSeconds: true, unknown: true },
		],
	] as const)("%s", async (_name, broken, expected) => {
		const db = openDb(":memory:");
		runMigrations(db);
		const recorder = new ProcessRecorder({ store: new HistoryStore({ db }) });
		const w = world();
		reading(w);
		w.sampler.onTick((tick) => recorder.record(tick));
		w.sampler.start();
		await w.advance(60_000);
		if (broken) w.state[broken] = true;
		const from = w.wall() + 60_000;
		await w.advance(5 * 60_000);
		const top = await historyTop(db, { from, to: w.wall() }, w.wall());
		const [photos] = top.shares;
		expect(top.processSeconds > 0).toBe(expected.processSeconds);
		expect((photos?.unknownBytes ?? 0) > 0).toBe(expected.unknown);
		expect(photos?.unnamedBytes).toBe(0);
		expect(photos?.likely?.program ?? null).toBe(
			broken ? null : "immich-server",
		);
		db.$client.close();
	});
});
