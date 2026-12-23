import { execFileSync } from "node:child_process";
import {
	closeSync,
	constants,
	mkdirSync,
	mkdtempSync,
	openSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MountName } from "@neo/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { readsOut } from "../../helper/held-up.js";
import { LIMITS } from "../../helper/limits.js";
import {
	createProcModule,
	defaultProcDeps,
	type ProcDeps,
} from "../../helper/proc.js";
import { historyTop } from "./history-query.js";
import { HistoryStore } from "./history-store.js";
import { ProcessRecorder } from "./recorder.js";
import { ProcessSampler } from "./sampler.js";

/**
 * One disk counter read that does not come back, the whole way: the helper's look over a made-up /proc (a named pipe
 * stands for the stuck `io`), the sampler, the recorder and the history's answer.
 */

const MIB = 1024 * 1024;
const NAS = "192.168.1.10:/v";

interface Proc {
	pid: number;
	ppid: number;
	name: string;
	read: number;
	faults: number;
	childFaults: number;
	/** Its `io` is a pipe nobody writes to. */
	stuck: boolean;
	/** The share it has a file open on; it reads it at that share's rate. */
	holds?: string;
}

/**
 * A nightly job: cron (1) -> bash (200) -> rsync (300) reads 100 MiB/s from the server's own disk for two minutes, then
 * both end, and the kernel adds each child's bytes to its parent. Beside it a player (400) reads a healthy share with
 * its file open. Process 900 has nothing to do with the job: its `io` never comes back, and it has a file open on
 * another share that is read too. A third share is read with nobody's file open on it.
 */
async function night() {
	const root = mkdtempSync(join(tmpdir(), "neo-held-up-io-"));
	mkdirSync(join(root, "proc"));
	writeFileSync(join(root, "passwd"), "root:x:0:0::/root:/bin/sh\n");
	const pipe = join(root, "proc", "900", "io");

	const procs = new Map<number, Proc>();
	const add = (p: Partial<Proc> & Pick<Proc, "pid" | "ppid" | "name">) => {
		const dir = join(root, "proc", String(p.pid));
		mkdirSync(dir);
		writeFileSync(join(dir, "cgroup"), "0::/\n");
		writeFileSync(join(dir, "cmdline"), `${p.name}\0`);
		if (p.stuck) execFileSync("mkfifo", [join(dir, "io")]);
		procs.set(p.pid, {
			read: 0,
			faults: 500,
			childFaults: 0,
			stuck: false,
			...p,
		});
	};
	/** What the kernel shows of the processes now. */
	const write = () => {
		for (const p of procs.values()) {
			const dir = join(root, "proc", String(p.pid));
			const fields = Array.from({ length: 50 }, () => "0");
			fields[0] = "S";
			fields[1] = String(p.ppid);
			fields[7] = String(p.faults);
			fields[8] = String(p.childFaults);
			fields[19] = "1000";
			writeFileSync(
				join(dir, "stat"),
				`${p.pid} (${p.name}) ${fields.join(" ")}\n`,
			);
			if (!p.stuck)
				writeFileSync(
					join(dir, "io"),
					`read_bytes: ${Math.round(p.read)}\nwrite_bytes: 0\n`,
				);
		}
	};
	const end = (pid: number) => {
		const p = procs.get(pid) as Proc;
		const parent = procs.get(p.ppid) as Proc;
		parent.read += p.read;
		parent.childFaults += p.faults + p.childFaults;
		procs.delete(pid);
		rmSync(join(root, "proc", String(pid)), { recursive: true });
	};

	const shares = ["photos", "media", "backups"].map((name, i) => ({
		name,
		device: `0:${41 + i}`,
		sent: 0,
	}));

	const s = { mono: 1_000_000 };
	const epoch = Date.parse("2026-10-20T10:00:00Z") - s.mono;
	const clock = () => epoch + s.mono;
	let timers: { id: number; at: number; run: () => void }[] = [];
	let ids = 0;

	const deps: ProcDeps = {
		...defaultProcDeps(),
		procRoot: join(root, "proc"),
		passwdFile: join(root, "passwd"),
		cpuCount: () => 1,
		now: clock,
		monotonic: () => s.mono,
		limits: { ...LIMITS, procDeadlineMs: 150, procSampleMinGapMs: 0 },
	};
	const { ops } = createProcModule(deps);

	const db = openDb(":memory:");
	runMigrations(db);
	const recorder = new ProcessRecorder({ store: new HistoryStore({ db }) });

	const sampler = new ProcessSampler({
		clock,
		monotonic: () => s.mono,
		timers: {
			setTimeout: (run, ms) => {
				ids += 1;
				timers.push({ id: ids, at: s.mono + ms, run });
				return ids;
			},
			clearTimeout: (id) => {
				timers = timers.filter((t) => t.id !== id);
			},
		},
		shares: () => shares.map((x) => x.name as MountName),
		nfsTables: async () => ({
			mountinfo: shares
				.map(
					(x, i) =>
						`${60 + i} 25 ${x.device} / /mnt/neo/${x.name} rw - nfs4 ${NAS}/${x.name} rw,addr=192.168.1.10\n`,
				)
				.join(""),
			mountstats: shares
				.map(
					(x) =>
						`device ${NAS}/${x.name} mounted on /mnt/neo/${x.name} with fstype nfs4 statvers=1.1\n\tbytes:\t0 0 0 0 ${x.sent} 0 0 0\n\tper-op statistics\n\tREAD: ${Math.floor(x.sent / MIB)} 0 0\n`,
				)
				.join(""),
		}),
		helper: {
			call: (async (op: string, args: { describe: number[] }) => {
				if (op === "proc.sample") {
					write();
					return ops["proc.sample"](args);
				}
				return {
					sampledAt: clock(),
					fdsRead: 2,
					truncated: false,
					shares: shares.map((x) => ({
						name: x.name,
						device: x.device,
						source: `${NAS}/${x.name}`,
					})),
					holders: [...procs.values()].flatMap((p) => {
						const share = shares.find((x) => x.name === p.holds);
						if (!share) return [];
						const file = {
							fd: 3,
							mountPoint: `/mnt/neo/${share.name}`,
							below: "/film.mkv",
							kind: "file",
							access: "read",
							append: false,
							pos: Math.round(share.sent),
							deleted: false,
							source: `${NAS}/${share.name}`,
						};
						return [
							{
								pid: p.pid,
								startTime: 1000,
								device: share.device,
								files: [file],
								more: 0,
							},
						];
					}),
				};
			}) as never,
		},
	});
	sampler.onTick((t) => recorder.record(t));

	// the helper reads real files: its answer takes real turns of the event loop
	const settle = () =>
		vi.waitFor(() => expect(timers.length).toBeGreaterThan(0), {
			timeout: 4000,
			interval: 2,
		});
	const advance = async (ms: number) => {
		const until = s.mono + ms;
		await settle();
		for (;;) {
			const next = timers
				.filter((t) => t.at <= until)
				.sort((a, b) => a.at - b.at)[0];
			if (!next) break;
			timers = timers.filter((t) => t !== next);
			const sec = Math.max(0, next.at - s.mono) / 1000;
			for (const x of shares) x.sent += 5 * MIB * sec;
			for (const p of procs.values()) if (p.holds) p.read += 5 * MIB * sec;
			const rsync = procs.get(300);
			if (rsync) rsync.read += 100 * MIB * sec;
			s.mono = Math.max(s.mono, next.at);
			next.run();
			await settle();
		}
		s.mono = until;
	};

	add({ pid: 1, ppid: 0, name: "cron" });
	add({ pid: 400, ppid: 1, name: "player", holds: "photos" });
	add({ pid: 900, ppid: 1, name: "stuck", holds: "media", stuck: true });
	try {
		sampler.start();
		await advance(65_000);
		const from = clock() - 5000;
		add({ pid: 200, ppid: 1, name: "bash" });
		add({ pid: 300, ppid: 200, name: "rsync" });
		await advance(120_000);
		const rsyncRead = (procs.get(300) as Proc).read;
		end(300);
		await advance(20_000);
		end(200);
		await advance(180_000);
		const top = await historyTop(
			db,
			{ from: from - (from % 60_000), to: clock() },
			clock(),
		);
		const live = sampler.latest;
		if (!live) throw new Error("no look");
		return { top, live, rsyncRead };
	} finally {
		sampler.stop();
		db.$client.close();
		await vi.waitFor(() => {
			try {
				closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
			} catch {
				// nobody reads it
			}
			expect(readsOut()).toBe(0);
		});
		rmSync(root, { recursive: true, force: true });
	}
}

describe("while one disk counter read is held up", () => {
	let seen: Awaited<ReturnType<typeof night>>;
	beforeAll(async () => {
		seen = await night();
	}, 30_000);
	afterAll(() => expect(readsOut()).toBe(0));

	const share = (name: string) => seen.top.shares.find((x) => x.share === name);
	const liveShare = (name: string) =>
		seen.live.shares.find((x) => x.share === name)?.judgement;

	it("the bytes of programs that ended are counted once", () => {
		const read = new Map(seen.top.users.map((u) => [u.program, u.readBytes]));
		// within what rsync did between the last look at it and its end
		expect(read.get("rsync")).toBeGreaterThan(seen.rsyncRead * 0.9);
		expect(read.get("bash") ?? 0).toBeLessThan(MIB);
		expect(read.get("cron") ?? 0).toBeLessThan(MIB);
	});

	it("a share whose processes could all be read still has its likely program", () => {
		expect(share("photos")?.likely?.program).toBe("player");
		expect(liveShare("photos")).toMatchObject({ named: "likely" });
	});

	it("the process without counters is never the likely one", () => {
		expect(share("media")?.likely).toBeNull();
		expect(share("media")?.openPrograms).toEqual(
			expect.not.arrayContaining([
				expect.objectContaining({ certainty: "likely" }),
			]),
		);
		expect(liveShare("media")).toMatchObject({
			named: "possible",
			partial: true,
		});
	});

	it("the history marks the minutes, and a share with nobody to name is not 'nobody'", () => {
		expect(seen.top.recordedMinutes).toBeGreaterThan(0);
		expect(seen.top.partialMinutes).toBe(seen.top.recordedMinutes);
		expect(share("backups")?.unknownBytes).toBeGreaterThan(0);
		expect(share("backups")?.unnamedBytes).toBe(0);
	});

	it("the live answer says it could not look at everything, not that nobody has a file open", () => {
		expect(liveShare("backups")).toMatchObject({
			named: "nobody",
			reason: "partial-list",
			partial: true,
		});
		// the list of processes itself is whole
		expect(seen.live.list?.truncated).toBe(false);
	});
});
