import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobKind, JobView } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Context } from "../context.js";
import { fixtureProbe } from "../media/fixtures.js";
import { MediaService } from "../media/service.js";
import { emulateFs, mediaRig } from "../media/test-support.js";
import { verdictOf } from "../media/tv-profile.js";
import { appRouter } from "./index.js";

let root: string;
let rig: ReturnType<typeof mediaRig>;
let service: MediaService;
let started: { kind: string; params: unknown }[];
let jobList: JobView[];
const rigs: Array<() => void> = [];

const job = (
	kind: JobKind,
	state: JobView["state"],
	target = "jellyfin",
	updatedAt = 5_000,
): JobView => ({
	id: `${kind.replace(/\W/g, "").slice(0, 8).padEnd(12, "x")}`,
	kind,
	state,
	progress: null,
	message: "",
	steps: [],
	target,
	createdAt: 1,
	updatedAt,
	result: null,
});

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-router-"));
	rig = mediaRig({ binds: [root] });
	rigs.push(rig.close);
	rig.respond((spec) => emulateFs(spec) ?? {});
	started = [];
	jobList = [];
	service = new MediaService({
		...rig.deps,
		jobs: {
			start: async (kind: JobKind, params: unknown) => {
				started.push({ kind, params });
				return job(kind, "running");
			},
			list: (filter?: { active?: boolean; kind?: JobKind }) =>
				jobList.filter(
					(j) =>
						(!filter?.kind || j.kind === filter.kind) &&
						(!filter?.active || j.state === "queued" || j.state === "running"),
				),
			cancel: async () => {},
		} as never,
	});
});
afterEach(() => {
	for (const c of rigs.splice(0)) c();
	rmSync(root, { recursive: true, force: true });
});

const ctx = (over: Partial<Context> = {}): Context =>
	({
		session: { id: "s1", ownerId: "owner-1" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: { media: service },
		deps: {
			db: rig.db,
			clock: () => 7_000,
			auth: { isActive: () => true },
			config: { features: [] },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		...over,
	}) as unknown as Context;

const caller = (over: Partial<Context> = {}) =>
	appRouter.createCaller(ctx(over));

const audits = () =>
	rig.db.$client
		.prepare("select action, target, actor, detail from audit order by id")
		.all() as {
		action: string;
		target: string | null;
		actor: string | null;
		detail: string | null;
	}[];

/** A movie on disk and in the store. */
function seed(
	rel: string,
	fixture: string,
	status: "needs" | "plays" | "done" | "failed" = "needs",
	stack = "jellyfin",
) {
	const abs = join(root, rel);
	mkdirSync(join(abs, ".."), { recursive: true });
	writeFileSync(abs, "");
	truncateSync(abs, 2 * 1024 * 1024);
	const st = statSync(abs);
	const probe = fixtureProbe(fixture);
	return rig.store.upsert({
		stack,
		bindHost: root,
		relPath: rel,
		size: st.size,
		mtimeMs: Math.floor(st.mtimeMs),
		probe,
		verdict: verdictOf(probe),
		status,
	});
}

describe("access", () => {
	test("every procedure needs a session and nothing starts", async () => {
		const anon = caller({ session: null } as never);
		const calls: Array<() => Promise<unknown>> = [
			() => anon.media.supported({ stack: "jellyfin" }),
			() => anon.media.list({ stack: "jellyfin" }),
			() => anon.media.scan({ stack: "jellyfin" }),
			() => anon.media.convert({ stack: "jellyfin", ids: ["a"] }),
			() => anon.media.stop({ stack: "jellyfin" }),
			() => anon.media.estimate({ stack: "jellyfin", ids: ["a"] }),
			() => anon.media.movePreview({ stack: "jellyfin", ids: ["a"] }),
			() => anon.media.move({ stack: "jellyfin", ids: ["a"] }),
			() => anon.media.deleteVersion({ stack: "jellyfin", id: "a" }),
		];
		for (const call of calls)
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(started).toEqual([]);
		expect(audits()).toEqual([]);
	});

	test("without the service the router answers not found", async () => {
		await expect(
			caller({ services: {} } as never).media.list({ stack: "jellyfin" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("inputs are checked: a bad stack name, no ids, more than 200 ids", async () => {
		const c = caller();
		await expect(c.media.list({ stack: "Bad Name" })).rejects.toThrow();
		await expect(
			c.media.convert({ stack: "jellyfin", ids: [] }),
		).rejects.toThrow();
		await expect(
			c.media.convert({ stack: "jellyfin", ids: Array(201).fill("a") }),
		).rejects.toThrow();
	});
});

describe("media.supported", () => {
	test("a Jellyfin service with a media folder and a device", async () => {
		expect(await caller().media.supported({ stack: "jellyfin" })).toEqual({
			supported: true,
		});
	});
	test("another stack, no device, no media folder", async () => {
		expect(await caller().media.supported({ stack: "web" })).toMatchObject({
			supported: false,
			reason: expect.stringMatching(/no Jellyfin/),
		});
		rig.svc.devices = [];
		expect(await caller().media.supported({ stack: "jellyfin" })).toMatchObject(
			{ supported: false, reason: expect.stringMatching(/GPU/) },
		);
		rig.svc.mediaBinds = [];
		expect(await caller().media.supported({ stack: "jellyfin" })).toMatchObject(
			{ supported: false, reason: expect.stringMatching(/media folder/) },
		);
	});
});

describe("media.list", () => {
	test("rows with what the tab shows, counts, the loose flag and the jobs", async () => {
		seed("Dune (2021)/Dune (2021).mkv", "av1-hdr10");
		seed("Loose Movie.mkv", "audio-truehd");
		seed("Plays (2020)/Plays (2020).mkv", "h264-8bit", "plays");
		seed("Refused/Refused.mkv", "hevc-dv5", "needs");
		rig.store.update(
			rig.store
				.list("jellyfin")
				.find((r) => r.relPath === "Refused/Refused.mkv")?.id ?? "",
			{ status: "refused" },
		);
		seed("Done (2019)/Done (2019).mkv", "av1-hdr10", "done");
		seed("Other (2018)/Other (2018).mkv", "av1-hdr10", "needs", "other");
		jobList = [
			job("media.scan", "succeeded", "jellyfin", 4_000),
			job("media.scan", "succeeded", "jellyfin", 6_000),
			job("media.tv-version", "running"),
		];
		const r = await caller().media.list({ stack: "jellyfin" });
		expect(r.counts).toEqual({
			plays: 1,
			audio: 1,
			video: 1,
			refused: 1,
			done: 1,
		});
		expect(r.rows.map((x) => x.title)).toEqual([
			"Done (2019)",
			"Dune (2021)",
			"Loose Movie",
			"Refused",
		]);
		const dune = r.rows.find((x) => x.title === "Dune (2021)");
		expect(dune).toMatchObject({
			folder: "Dune (2021)",
			video: "3840x2160 AV1 10-bit",
			hdr: "HDR10",
			audio: ["E-AC3 5.1"],
			verdict: {
				kind: "video",
				reasons: ["AV1 video (the TV has no AV1 decoder)"],
			},
			status: "needs",
			loose: false,
			capped: false,
			durationSec: 7200,
		});
		expect(r.rows.find((x) => x.title === "Loose Movie")).toMatchObject({
			loose: true,
			audio: ["TrueHD 7.1", "AC3 5.1"],
			folder: "",
		});
		expect(r.lastScan).toBe(6_000);
		expect(r.convertJob).not.toBeNull();
		expect(r.scanJob).toBeNull();
	});

	test("a stack that is not Jellyfin is not found", async () => {
		await expect(caller().media.list({ stack: "web" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("media.scan", () => {
	test("starts the scan job and audits it; a second scan while one runs is refused", async () => {
		const r = await caller().media.scan({ stack: "jellyfin" });
		expect(started).toEqual([
			{ kind: "media.scan", params: { stack: "jellyfin" } },
		]);
		expect(r.jobId).toMatch(/^[a-z0-9]{12}$/);
		expect(audits().map((a) => [a.action, a.target, a.actor])).toEqual([
			["media.scan", "jellyfin", "owner-1"],
		]);
		jobList = [job("media.scan", "running")];
		await expect(
			caller().media.scan({ stack: "jellyfin" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(caller().media.scan({ stack: "web" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(started).toHaveLength(1);
	});
});

describe("media.stop", () => {
	test("cancels the stack's conversion job and audits it; another stack's job and a scan are left alone", async () => {
		const cancelled: string[] = [];
		service = new MediaService({
			...rig.deps,
			jobs: {
				start: async () => job("media.scan", "running"),
				list: (f?: { active?: boolean; kind?: JobKind }) =>
					jobList.filter((j) => !f?.kind || j.kind === f.kind),
				cancel: async (id: string) => {
					cancelled.push(id);
				},
			} as never,
		});
		const mine = { ...job("media.tv-version", "running"), id: "conv00000001" };
		jobList = [
			mine,
			{ ...job("media.tv-version", "running", "other"), id: "conv00000002" },
			{ ...job("media.scan", "running"), id: "scan00000001" },
		];
		const r = await caller().media.stop({ stack: "jellyfin" });
		expect(r).toEqual({ stopped: 1 });
		expect(cancelled).toEqual(["conv00000001"]);
		const log = audits();
		expect(log.map((a) => [a.action, a.target, a.actor])).toEqual([
			["media.stop", "jellyfin", "owner-1"],
		]);
		expect(JSON.parse(log[0]?.detail ?? "{}")).toEqual({
			jobs: ["conv00000001"],
		});
		// nothing running: nothing to stop
		jobList = [];
		expect(await caller().media.stop({ stack: "jellyfin" })).toEqual({
			stopped: 0,
		});
		await expect(caller().media.stop({ stack: "web" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});

describe("media.convert", () => {
	test("queues the movies in order, starts the job and audits it", async () => {
		const a = seed("A (2020)/A (2020).mkv", "audio-truehd");
		const b = seed("B (2020)/B (2020).mkv", "av1-hdr10", "failed");
		const r = await caller().media.convert({
			stack: "jellyfin",
			ids: [b.id, a.id],
		});
		expect(r.queued).toBe(2);
		expect(started).toEqual([
			{ kind: "media.tv-version", params: { stack: "jellyfin" } },
		]);
		expect(rig.store.nextQueued("jellyfin")?.id).toBe(b.id);
		expect(rig.store.get(a.id)?.status).toBe("queued");
		const log = audits();
		expect(log.map((x) => x.action)).toEqual(["media.convert"]);
		expect(JSON.parse(log[0]?.detail ?? "{}")).toMatchObject({
			movies: [b.id, a.id],
		});
	});

	test("while a conversion runs for the stack, more movies join its queue and no second job starts", async () => {
		const a = seed("A (2020)/A (2020).mkv", "audio-truehd");
		jobList = [job("media.tv-version", "running")];
		const r = await caller().media.convert({ stack: "jellyfin", ids: [a.id] });
		expect(started).toEqual([]);
		expect(r.jobId).toBe(jobList[0]?.id);
		expect(rig.store.get(a.id)?.status).toBe("queued");
	});

	test("refusals queue nothing: unknown stack, a stack that is not Jellyfin, ids of another stack, unknown ids, plays, refused, done, queued, another stack converting", async () => {
		const ok = seed("A (2020)/A (2020).mkv", "audio-truehd");
		const plays = seed("P (2020)/P (2020).mkv", "h264-8bit", "plays");
		const refused = seed("R (2020)/R (2020).mkv", "hevc-dv5");
		const done = seed("D (2020)/D (2020).mkv", "av1-hdr10", "done");
		const queued = seed("Q (2020)/Q (2020).mkv", "av1-hdr10");
		rig.store.queue([queued.id]);
		const foreign = seed(
			"F (2020)/F (2020).mkv",
			"av1-hdr10",
			"needs",
			"other",
		);
		const c = caller();
		const conv = (stack: string, ids: string[]) =>
			c.media.convert({ stack, ids });
		await expect(conv("nope", [ok.id])).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(conv("web", [ok.id])).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(conv("jellyfin", [foreign.id])).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(conv("jellyfin", ["zzz"])).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(conv("jellyfin", [plays.id])).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringMatching(/plays directly/),
		});
		await expect(conv("jellyfin", [refused.id])).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringMatching(/cannot get a TV version/),
		});
		await expect(conv("jellyfin", [done.id])).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringMatching(/already/),
		});
		await expect(conv("jellyfin", [queued.id])).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		// one bad id among good ones queues none of them
		await expect(conv("jellyfin", [ok.id, plays.id])).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(rig.store.get(ok.id)?.status).toBe("needs");
		jobList = [job("media.tv-version", "running", "other")];
		await expect(conv("jellyfin", [ok.id])).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(rig.store.get(ok.id)?.status).toBe("needs");
		expect(started).toEqual([]);
		expect(audits()).toEqual([]);
	});

	test("a Convert while the stack's stopped job still winds down is refused with a message and queues nothing", async () => {
		const a = seed("A (2020)/A (2020).mkv", "audio-truehd");
		const winding = new Set(["jellyfin"]);
		service = new MediaService({
			...rig.deps,
			winding,
			jobs: {
				start: async (kind: JobKind, params: unknown) => {
					started.push({ kind, params });
					return job(kind, "running");
				},
				list: () => [],
				cancel: async () => {},
			} as never,
		});
		await expect(
			caller().media.convert({ stack: "jellyfin", ids: [a.id] }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/still stopping/),
		});
		expect(rig.store.get(a.id)?.status).toBe("needs");
		expect(started).toEqual([]);
		expect(audits()).toEqual([]);
		// once the job is over, the same click works
		winding.clear();
		await caller().media.convert({ stack: "jellyfin", ids: [a.id] });
		expect(rig.store.get(a.id)?.status).toBe("queued");
	});

	test("a job that cannot start puts the rows back", async () => {
		const a = seed("A (2020)/A (2020).mkv", "audio-truehd");
		const svc = new MediaService({
			...rig.deps,
			jobs: {
				start: async () => {
					throw new Error("no");
				},
				list: () => [],
				cancel: async () => {},
			} as never,
		});
		await expect(svc.convert("jellyfin", [a.id])).rejects.toThrow("no");
		expect(rig.store.get(a.id)?.status).toBe("needs");
	});
});

describe("media.estimate", () => {
	test("an audio fix copies the file; a video fix is bitrate times duration", async () => {
		const a = seed("A (2020)/A (2020).mkv", "audio-truehd");
		const v = seed("V (2020)/V (2020).mkv", "av1-hdr10");
		const sd = seed("S (2020)/S (2020).mkv", "h264-high10");
		const r = await caller().media.estimate({
			stack: "jellyfin",
			ids: [a.id, v.id, sd.id],
		});
		expect(r[0]).toEqual({
			id: a.id,
			bytes: 2 * 1024 * 1024,
			seconds: Math.round((2 * 1024 * 1024) / (80 * 1024 * 1024)),
		});
		// av1-hdr10: 20 Mbit/s source -> 32 Mbit/s target, 7200 s, 4K at 1.2x
		expect(r[1]).toEqual({
			id: v.id,
			bytes: Math.round((32_000_000 * 7200) / 8),
			seconds: 8640,
		});
		// h264-high10: 1440 s, 1080p at 0.4x, 5 Mbit/s -> 8 Mbit/s
		expect(r[2]).toEqual({
			id: sd.id,
			bytes: Math.round((8_000_000 * 1440) / 8),
			seconds: 576,
		});
	});
});

describe("media.movePreview and media.move", () => {
	test("the preview lists every file with its new path and the refusals with their reason", async () => {
		const a = seed("Dune (2021).mkv", "audio-truehd");
		writeFileSync(join(root, "Dune (2021).en.srt"), "s");
		const b = seed("Heat (1995).mkv", "audio-truehd");
		mkdirSync(join(root, "Heat (1995)"));
		const own = seed("Own (2000)/Own (2000).mkv", "audio-truehd");
		const q = seed("Q (2020).mkv", "audio-truehd");
		rig.store.queue([q.id]);
		const r = await caller().media.movePreview({
			stack: "jellyfin",
			ids: [a.id, b.id, own.id, q.id],
		});
		expect(r).toEqual([
			{
				id: a.id,
				title: "Dune (2021)",
				ok: true,
				targetDir: "Dune (2021)",
				moves: [
					{ from: "Dune (2021).mkv", to: "Dune (2021)/Dune (2021).mkv" },
					{ from: "Dune (2021).en.srt", to: "Dune (2021)/Dune (2021).en.srt" },
				],
			},
			{
				id: b.id,
				title: "Heat (1995)",
				ok: false,
				reason: expect.stringMatching(/already exists/),
			},
			{
				id: own.id,
				title: "Own (2000)",
				ok: false,
				reason: "it is already in its own folder",
			},
			{
				id: q.id,
				title: "Q (2020)",
				ok: false,
				reason: "it is queued or converting",
			},
		]);
		// nothing moved
		expect(existsSync(join(root, "Dune (2021).mkv"))).toBe(true);
	});

	test("the preview shows a loose movie's TV version moving along", async () => {
		const a = seed("Dune (2021).mkv", "audio-truehd", "done");
		writeFileSync(join(root, "Dune (2021) - TV.mkv"), "tv");
		const [r] = await caller().media.movePreview({
			stack: "jellyfin",
			ids: [a.id],
		});
		expect(r).toMatchObject({
			ok: true,
			moves: [
				{ from: "Dune (2021).mkv", to: "Dune (2021)/Dune (2021).mkv" },
				{
					from: "Dune (2021) - TV.mkv",
					to: "Dune (2021)/Dune (2021) - TV.mkv",
				},
			],
		});
	});

	test("move starts the tidy job with the ids and audits it; a second move while one runs is refused", async () => {
		const a = seed("Dune (2021).mkv", "audio-truehd");
		const r = await caller().media.move({ stack: "jellyfin", ids: [a.id] });
		expect(started).toEqual([
			{ kind: "media.tidy", params: { stack: "jellyfin", items: [a.id] } },
		]);
		expect(r.jobId).toMatch(/^[a-z0-9]{12}$/);
		expect(audits().map((x) => x.action)).toEqual(["media.move"]);
		jobList = [job("media.tidy", "running")];
		await expect(
			caller().media.move({ stack: "jellyfin", ids: [a.id] }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			caller().media.move({ stack: "jellyfin", ids: ["zzz"] }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("media.deleteVersion", () => {
	test("removes the TV version file in a container as the service's user, resets the row and audits", async () => {
		const row = seed("Dune (2021)/Dune (2021).mkv", "av1-hdr10", "done");
		const tv = join(root, "Dune (2021)", "Dune (2021) - TV.mkv");
		writeFileSync(tv, "tv");
		expect(
			await caller().media.deleteVersion({ stack: "jellyfin", id: row.id }),
		).toEqual({ ok: true });
		expect(existsSync(tv)).toBe(false);
		expect(existsSync(join(root, "Dune (2021)", "Dune (2021).mkv"))).toBe(true);
		expect(rig.store.get(row.id)?.status).toBe("needs");
		const rm = rig.calls.find((c) => c.entrypoint === "/bin/rm");
		expect(rm).toMatchObject({
			args: ["-f", "--", "/work/Dune (2021) - TV.mkv"],
			user: "1000:1000",
			network: "none",
			mounts: [
				{
					source: join(root, "Dune (2021)"),
					target: "/work",
					readOnly: false,
					type: "bind",
				},
			],
		});
		expect(audits().map((a) => a.action)).toEqual(["media.deleteVersion"]);
	});

	test("a loose movie's TV version is removed by its own name; the movie is never touched", async () => {
		const row = seed("Loose.mkv", "av1-hdr10", "done");
		writeFileSync(join(root, "Loose - TV.mkv"), "tv");
		await caller().media.deleteVersion({ stack: "jellyfin", id: row.id });
		expect(existsSync(join(root, "Loose - TV.mkv"))).toBe(false);
		expect(existsSync(join(root, "Loose.mkv"))).toBe(true);
	});

	test("refuses a missing TV version, a symlink, a queued movie, another stack's movie and a path through a link", async () => {
		const row = seed("Dune (2021)/Dune (2021).mkv", "av1-hdr10", "done");
		const del = (id: string, stack = "jellyfin") =>
			caller().media.deleteVersion({ stack, id });
		await expect(del(row.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
		const secret = join(root, "secret.txt");
		writeFileSync(secret, "keep");
		symlinkSync(secret, join(root, "Dune (2021)", "Dune (2021) - TV.mkv"));
		await expect(del(row.id)).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(existsSync(secret)).toBe(true);
		rig.store.queue([row.id]);
		await expect(del(row.id)).rejects.toMatchObject({ code: "CONFLICT" });
		const foreign = seed("F (2020)/F (2020).mkv", "av1-hdr10", "done", "other");
		await expect(del(foreign.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(del("zzz")).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(rig.calls.some((c) => c.entrypoint === "/bin/rm")).toBe(false);
		expect(audits()).toEqual([]);
	});

	test("a movie that is not marked done is refused even when a file with the reserved name is there", async () => {
		const row = seed("Dune (2021)/Dune (2021).mkv", "av1-hdr10", "needs");
		const tv = join(root, "Dune (2021)", "Dune (2021) - TV.mkv");
		writeFileSync(tv, "made by hand");
		await expect(
			caller().media.deleteVersion({ stack: "jellyfin", id: row.id }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(existsSync(tv)).toBe(true);
		expect(rig.calls.some((c) => c.entrypoint === "/bin/rm")).toBe(false);
	});

	test("a failing removal is an error and the row stays", async () => {
		const row = seed("Dune (2021)/Dune (2021).mkv", "av1-hdr10", "done");
		writeFileSync(join(root, "Dune (2021)", "Dune (2021) - TV.mkv"), "tv");
		rig.respond(() => ({ code: 1, lines: ["rm: Permission denied"] }));
		await expect(
			caller().media.deleteVersion({ stack: "jellyfin", id: row.id }),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: expect.stringMatching(/Permission denied/),
		});
		expect(rig.store.get(row.id)?.status).toBe("done");
		expect(audits()).toEqual([]);
	});
});
