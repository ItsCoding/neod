import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { RunOnceSpec } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { fixtureJson, fixtureProbe } from "../../media/fixtures.js";
import {
	bindOf,
	emulateFs,
	jobCtx,
	mediaRig,
	probedPath,
	type Reply,
} from "../../media/test-support.js";
import { verdictOf } from "../../media/tv-profile.js";
import {
	createMediaTvVersionJob,
	MediaTvVersionParams,
	sweepMedia,
	sweepParts,
} from "./media-tv-version.js";

let root: string;
const rigs: Array<() => void> = [];
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-conv-"));
});
afterEach(() => {
	for (const c of rigs.splice(0)) c();
	rmSync(root, { recursive: true, force: true });
});

type Json = { streams: Record<string, unknown>[] } & Record<string, unknown>;
/** What ffprobe says about a good result of the fix of `fixture`. */
function goodOutput(fixture: string, kind: "audio" | "video"): unknown {
	const j = structuredClone(fixtureJson(fixture)) as Json;
	if (kind === "audio") {
		for (const s of j.streams)
			if (s.codec_name === "truehd") {
				s.codec_name = "eac3";
				s.channels = 6;
			}
	} else {
		const v = j.streams[0] as Record<string, unknown>;
		v.codec_name = "hevc";
		v.profile = "Main 10";
		v.bit_rate = "32000000";
	}
	return j;
}

interface Movie {
	id: string;
	rel: string;
	folder: string;
	part: string;
	target: string;
}

function setup(opts: { devices?: string[] } = {}) {
	const r = mediaRig({ binds: [root] });
	rigs.push(r.close);
	if (opts.devices) r.svc.devices = opts.devices;
	r.ownJobs.add("oldjobaaaaaa");
	const job = createMediaTvVersionJob(() => r.deps);
	/** A movie on disk and in the store, queued. */
	const seed = (
		fixture: string,
		name = "Movie (2020)",
		over: { queue?: boolean; status?: "needs" | "failed" } = {},
	): Movie => {
		const folder = join(root, name);
		mkdirSync(folder, { recursive: true });
		const file = join(folder, `${name}.mkv`);
		writeFileSync(file, "");
		truncateSync(file, 2 * 1024 * 1024);
		const st = statSync(file);
		const probe = fixtureProbe(fixture);
		const row = r.store.upsert({
			stack: "jellyfin",
			bindHost: root,
			relPath: `${name}/${name}.mkv`,
			size: st.size,
			mtimeMs: Math.floor(st.mtimeMs),
			probe,
			verdict: verdictOf(probe),
			status: over.status ?? "needs",
		});
		if (over.queue !== false) r.store.queue([row.id]);
		return {
			id: row.id,
			rel: row.relPath,
			folder,
			part: join(folder, `.${name} - TV.mkv.part`),
			target: join(folder, `${name} - TV.mkv`),
		};
	};
	const run = () => {
		const c = jobCtx(
			MediaTvVersionParams.parse({ stack: "jellyfin" }),
			"newjobaaaaaa",
		);
		return { ...c, done: job.run(c.ctx as never) };
	};
	/** An ffmpeg that writes the .part, a probe that answers for it, and the file commands. */
	const converter = (
		fixtureOf: (spec: RunOnceSpec) => unknown,
		ffmpeg: (
			spec: RunOnceSpec,
			out: string,
		) => Reply | Promise<Reply> = () => ({
			lines: [
				"out_time_us=1000000",
				"fps=61.0",
				"speed=2x",
				"progress=continue",
			],
		}),
	) =>
		r.respond(async (spec) => {
			const fs = emulateFs(spec);
			if (fs) return fs;
			if (spec.entrypoint?.endsWith("/ffmpeg")) {
				const out = spec.args.at(-1) ?? "";
				// ffmpeg creates its output file at once
				writeFileSync(join(bindOf(spec), basename(out)), "partial");
				return ffmpeg(spec, out);
			}
			if (probedPath(spec) !== null)
				return { lines: [JSON.stringify(fixtureOf(spec))] };
			return {};
		});
	const ffmpegCalls = () =>
		r.calls.filter((c) => c.entrypoint?.endsWith("/ffmpeg"));
	return { ...r, job, seed, run, converter, ffmpegCalls };
}

const files = (dir: string) => readdirSync(dir).sort();

describe("MediaTvVersionParams", () => {
	test("a stack name and nothing else", () => {
		expect(MediaTvVersionParams.safeParse({ stack: "jellyfin" }).success).toBe(
			true,
		);
		expect(
			MediaTvVersionParams.safeParse({ stack: "jellyfin", ids: [] }).success,
		).toBe(false);
	});
});

describe("media.tv-version", () => {
	test("an audio fix: the video is copied, no GPU, the result is checked and renamed", async () => {
		const t = setup();
		const m = t.seed("audio-truehd");
		t.converter(() => goodOutput("audio-truehd", "audio"));
		const c = t.run();
		expect(await c.done).toMatchObject({ done: 1, failed: 0 });
		expect(files(m.folder)).toEqual([
			"Movie (2020) - TV.mkv",
			"Movie (2020).mkv",
		]);
		expect(t.store.get(m.id)).toMatchObject({
			status: "done",
			progress: 1,
			partJob: null,
			statusDetail: null,
		});

		const [ff] = t.ffmpegCalls();
		expect(ff).toMatchObject({
			entrypoint: "/usr/lib/jellyfin-ffmpeg/ffmpeg",
			image: t.svc.image,
			user: "1000:1000",
			network: "none",
			cpuShares: 256,
			labels: { "dev.neo.media": "1", "dev.neo.job": "newjobaaaaaa" },
			mounts: [
				{ source: m.folder, target: "/work", readOnly: false, type: "bind" },
			],
		});
		expect(ff?.devices).toBeUndefined();
		expect(ff?.groupAdd).toBeUndefined();
		expect(ff?.args).not.toContain("-hwaccel");
		expect(ff?.args).toContain("/work/Movie (2020).mkv");
		expect(ff?.args.at(-1)).toBe("/work/.Movie (2020) - TV.mkv.part");

		// the result is probed read-only, then renamed with mv -n -T
		const probe = t.calls.find(
			(x) => probedPath(x) === ".Movie (2020) - TV.mkv.part",
		);
		expect(probe?.mounts[0]).toMatchObject({
			source: m.folder,
			target: "/media",
			readOnly: true,
		});
		const mv = t.calls.find((x) => x.entrypoint === "/bin/mv");
		expect(mv?.args).toEqual([
			"-n",
			"-T",
			"--",
			"/work/.Movie (2020) - TV.mkv.part",
			"/work/Movie (2020) - TV.mkv",
		]);
		expect(mv?.mounts[0]).toMatchObject({ readOnly: false, target: "/work" });
	});

	test("a video fix passes the service's device and groups", async () => {
		const t = setup();
		const m = t.seed("av1-hdr10");
		t.converter(() => goodOutput("av1-hdr10", "video"));
		await t.run().done;
		const [ff] = t.ffmpegCalls();
		expect(ff?.devices).toEqual(["/dev/dri/renderD128"]);
		expect(ff?.groupAdd).toEqual(["992"]);
		expect(ff?.args).toContain("hevc_vaapi");
		expect(t.store.get(m.id)?.status).toBe("done");
		expect(existsSync(m.target)).toBe(true);
	});

	test("VA-API opens the render node even when card0 is listed first", async () => {
		const t = setup({ devices: ["/dev/dri/card0", "/dev/dri/renderD128"] });
		t.seed("av1-hdr10");
		t.converter(() => goodOutput("av1-hdr10", "video"));
		await t.run().done;
		expect(t.ffmpegCalls()[0]?.args).toContain("vaapi=va:/dev/dri/renderD128");
	});

	test("a video fix without a device in the service fails the row before anything runs", async () => {
		const t = setup({ devices: [] });
		const m = t.seed("av1-hdr10");
		t.converter(() => goodOutput("av1-hdr10", "video"));
		await t.run().done;
		expect(t.ffmpegCalls()).toHaveLength(0);
		expect(t.store.get(m.id)).toMatchObject({
			status: "failed",
			statusDetail: expect.stringMatching(/no GPU device/),
		});
	});

	test("progress lines become percent, fps and time left on the job and the row", async () => {
		const t = setup();
		const m = t.seed("audio-truehd");
		// the fixture runs 7200 s: 3600 s done at 2x leaves 30 minutes
		t.converter(
			() => goodOutput("audio-truehd", "audio"),
			() => ({
				lines: [
					"ffmpeg version 7 Copyright",
					"frame=10",
					"fps=61.5",
					"out_time_us=3600000000",
					"speed=2.0x",
					"progress=continue",
					"Press [q] to stop",
					"progress=end",
				],
			}),
		);
		const c = t.run();
		await c.done;
		const msg = c.progress.map((p) => p.message);
		expect(msg).toContain("Movie (2020): 50 %, 62 fps, 30 min left");
		expect(
			c.progress.find((p) => p.message.startsWith("Movie (2020): 50"))?.percent,
		).toBe(50);
		// non-progress lines go to the job log, progress lines do not
		expect(c.logs).toContain("ffmpeg version 7 Copyright");
		expect(c.logs).toContain("Press [q] to stop");
		expect(c.logs.some((l) => l.startsWith("fps="))).toBe(false);
		expect(t.store.get(m.id)?.progress).toBe(1);
	});

	test("ffmpeg's twice-a-second reports do not each become a job write: one per 2 s, and at once when the percentage moves", async () => {
		const t = setup();
		t.seed("audio-truehd");
		const block = (sec: number) => [
			"fps=60.0",
			`out_time_us=${sec * 1_000_000}`,
			"speed=2.0x",
			"progress=continue",
		];
		// 7200 s long: 10 blocks within 1 % (72 s), then 3 within the next percent
		t.converter(
			() => goodOutput("audio-truehd", "audio"),
			() => ({
				lines: [
					...Array.from({ length: 10 }, (_, i) => block(i + 1)).flat(),
					...Array.from({ length: 3 }, (_, i) => block(80 + i)).flat(),
				],
			}),
		);
		const c = t.run();
		await c.done;
		const percents = c.progress.map((p) => p.percent);
		// the first block opens 0 %, the eleventh opens 1 %; the rest fall inside the 2 s window
		expect(percents.filter((p) => p === 0)).toHaveLength(1);
		expect(percents.filter((p) => p === 1)).toHaveLength(1);
	});

	test("the job log keeps only ffmpeg's last 200 lines", async () => {
		const t = setup();
		t.seed("audio-truehd");
		t.converter(
			() => goodOutput("audio-truehd", "audio"),
			() => ({ lines: Array.from({ length: 500 }, (_, i) => `line ${i}`) }),
		);
		const c = t.run();
		await c.done;
		const kept = c.logs.filter((l) => l.startsWith("line "));
		expect(kept).toHaveLength(200);
		expect(kept[0]).toBe("line 300");
	});

	test("a result that fails the check is removed and the row says which check", async () => {
		const t = setup();
		const m = t.seed("audio-truehd");
		// the output still has TrueHD
		t.converter(() => fixtureJson("audio-truehd"));
		await t.run().done;
		expect(files(m.folder)).toEqual(["Movie (2020).mkv"]);
		expect(t.store.get(m.id)).toMatchObject({
			status: "failed",
			progress: null,
			partJob: null,
			statusDetail: expect.stringMatching(
				/failed the check: the TV would still not play/,
			),
		});
		expect(t.calls.some((x) => x.entrypoint === "/bin/mv")).toBe(false);
	});

	test("teletext and EIA-608 subtitles of a .ts are left out with a reason in the log; the check expects the dropped number", async () => {
		const t = setup();
		const m = t.seed("ts-teletext");
		const j = structuredClone(fixtureJson("ts-teletext")) as Json;
		j.format = { ...(j.format as object), format_name: "matroska,webm" };
		j.streams = j.streams
			.filter(
				(s) => !["dvb_teletext", "eia_608"].includes(s.codec_name as string),
			)
			.map((s) =>
				s.codec_name === "opus"
					? { ...s, codec_name: "eac3", channels: 6 }
					: s.codec_name === "mov_text"
						? { ...s, codec_name: "subrip" }
						: s,
			);
		t.converter(() => j);
		const c = t.run();
		expect(await c.done).toMatchObject({ done: 1, failed: 0 });
		expect(t.store.get(m.id)).toMatchObject({ status: "done" });
		expect(c.logs).toContain(
			"Movie (2020): subtitle track 1 (dvb_teletext) is left out of the TV version, Matroska cannot hold it; the movie keeps it",
		);
		expect(c.logs.some((l) => l.includes("track 3 (eia_608)"))).toBe(true);
		const [ff] = t.ffmpegCalls();
		expect(ff?.args).toContain("0:s:1");
		expect(ff?.args).not.toContain("0:s?");
	});

	test("ffmpeg failing removes the .part and names the last line", async () => {
		const t = setup();
		const m = t.seed("audio-truehd");
		t.converter(
			() => goodOutput("audio-truehd", "audio"),
			() => ({
				code: 1,
				lines: ["something", "Error while decoding stream #0:1"],
			}),
		);
		await t.run().done;
		expect(files(m.folder)).toEqual(["Movie (2020).mkv"]);
		expect(t.store.get(m.id)).toMatchObject({
			status: "failed",
			statusDetail: "ffmpeg failed (exit 1): Error while decoding stream #0:1",
		});
	});

	test("too little free space refuses before ffmpeg: 2x for a video fix, 1.2x for an audio fix", async () => {
		const t = setup();
		const a = t.seed("audio-truehd", "A (2020)");
		const v = t.seed("av1-hdr10", "V (2021)");
		t.converter(() => goodOutput("audio-truehd", "audio"));
		const size = 2 * 1024 * 1024;
		t.deps.freeBytes = async () => Math.ceil(size * 1.5);
		await t.run().done;
		expect(t.store.get(a.id)?.status).toBe("done");
		expect(t.store.get(v.id)).toMatchObject({
			status: "failed",
			statusDetail: expect.stringMatching(/not enough free space/),
		});
		expect(t.ffmpegCalls()).toHaveLength(1);
	});

	test("a .part of something else is in the way: the row fails and the file stays", async () => {
		const t = setup();
		const m = t.seed("audio-truehd");
		writeFileSync(m.part, "foreign");
		t.converter(() => goodOutput("audio-truehd", "audio"));
		await t.run().done;
		expect(t.ffmpegCalls()).toHaveLength(0);
		expect(existsSync(m.part)).toBe(true);
		expect(t.store.get(m.id)).toMatchObject({
			status: "failed",
			statusDetail: expect.stringMatching(/from something else/),
		});
	});

	test("a .part of an earlier neod job is removed first", async () => {
		const t = setup();
		const m = t.seed("audio-truehd");
		writeFileSync(m.part, "old");
		t.store.update(m.id, { partJob: "oldjobaaaaaa" });
		t.converter(() => goodOutput("audio-truehd", "audio"));
		await t.run().done;
		expect(t.store.get(m.id)?.status).toBe("done");
		expect(t.calls.some((x) => x.entrypoint === "/bin/rm")).toBe(true);
		expect(existsSync(m.target)).toBe(true);
	});

	test("a .part marked with a job that is not neod's conversion job is not removed", async () => {
		const t = setup();
		const m = t.seed("audio-truehd");
		writeFileSync(m.part, "old");
		t.store.update(m.id, { partJob: "unknownjobaa" });
		t.converter(() => goodOutput("audio-truehd", "audio"));
		await t.run().done;
		expect(t.store.get(m.id)?.status).toBe("failed");
		expect(existsSync(m.part)).toBe(true);
	});

	test("Stop removes the .part, puts the row and the rest of the queue back to needs and clears the containers", async () => {
		const t = setup();
		const a = t.seed("audio-truehd", "A (2020)");
		const b = t.seed("audio-truehd", "B (2020)");
		let started!: () => void;
		const running = new Promise<void>((r) => {
			started = r;
		});
		t.converter(
			() => goodOutput("audio-truehd", "audio"),
			async (spec) => {
				started();
				await new Promise<void>((_r, reject) => {
					spec.signal?.addEventListener("abort", () =>
						reject(new Error("docker was cancelled")),
					);
				});
				return {};
			},
		);
		const c2 = t.run();
		await running;
		expect(existsSync(a.part)).toBe(true);
		expect(t.store.get(a.id)?.status).toBe("converting");
		c2.controller.abort();
		await c2.done;
		expect(existsSync(a.part)).toBe(false);
		expect(t.store.get(a.id)).toMatchObject({
			status: "needs",
			progress: null,
			partJob: null,
		});
		expect(t.store.get(b.id)).toMatchObject({
			status: "needs",
			queuedAt: null,
		});
		expect(t.ffmpegCalls()).toHaveLength(1);
		// only this job's containers, never a concurrent scan probe, move or delete
		expect(t.removed).toEqual(["dev.neo.media=1#newjobaaaaaa"]);
		// the removal of the .part ran without the signal that was aborted
		const rm = t.calls.find((x) => x.entrypoint === "/bin/rm");
		expect(rm?.signal?.aborted).toBe(false);
	});

	test("the stack is 'winding down' from the Stop until the job's cleanup is over, so a Convert in between can be refused", async () => {
		const t = setup();
		const winding = new Set<string>();
		t.deps.winding = winding;
		t.seed("audio-truehd", "A (2020)");
		let started!: () => void;
		const running = new Promise<void>((r) => {
			started = r;
		});
		let release!: () => void;
		const cleanup = new Promise<void>((r) => {
			release = r;
		});
		t.converter(
			() => goodOutput("audio-truehd", "audio"),
			async (spec) => {
				started();
				await new Promise<void>((_r, reject) => {
					spec.signal?.addEventListener("abort", () => reject(new Error("x")));
				});
				return {};
			},
		);
		// the cleanup (removing the .part) takes a while
		const respond = t.deps.docker.runOnce;
		t.deps.docker.runOnce = async (spec) => {
			if (spec.entrypoint === "/bin/rm") await cleanup;
			return respond(spec);
		};
		const c = t.run();
		await running;
		expect(winding.has("jellyfin")).toBe(false);
		c.controller.abort();
		expect(winding.has("jellyfin")).toBe(true);
		await new Promise((r) => setTimeout(r, 20));
		expect(winding.has("jellyfin")).toBe(true);
		release();
		await c.done;
		expect(winding.has("jellyfin")).toBe(false);
	});

	test("a job that cannot start (no Jellyfin service) fails and leaves no row queued: they are back at needs with the reason (I5)", async () => {
		const t = setup();
		const a = t.seed("audio-truehd", "A (2020)");
		const b = t.seed("audio-truehd", "B (2020)");
		t.store.update(b.id, { status: "converting", progress: 0.3 });
		t.deps.serviceOf = async () => null;
		await expect(t.run().done).rejects.toThrow(/no Jellyfin service/);
		for (const id of [a.id, b.id])
			expect(t.store.get(id)).toMatchObject({
				status: "needs",
				progress: null,
				queuedAt: null,
				statusDetail: expect.stringMatching(
					/The conversion could not run: jellyfin has no Jellyfin service/,
				),
			});
		expect(t.calls).toHaveLength(0);
	});

	test("an error outside any row (the database) also puts the queue back", async () => {
		const t = setup();
		const a = t.seed("audio-truehd");
		t.converter(() => goodOutput("audio-truehd", "audio"));
		const original = t.store.nextQueued.bind(t.store);
		t.store.nextQueued = (stack: string) => {
			const row = original(stack);
			if (row) throw new Error("database is locked");
			return row;
		};
		await expect(t.run().done).rejects.toThrow(/database is locked/);
		expect(t.store.get(a.id)).toMatchObject({
			status: "needs",
			statusDetail: expect.stringMatching(/database is locked/),
		});
	});

	test("the queue runs oldest first, one at a time", async () => {
		const t = setup();
		const a = t.seed("audio-truehd", "A (2020)", { queue: false });
		const b = t.seed("audio-truehd", "B (2020)", { queue: false });
		const c = t.seed("audio-truehd", "C (2020)", { queue: false });
		t.store.queue([c.id, a.id, b.id]);
		let running = 0;
		let peak = 0;
		const order: string[] = [];
		t.converter(
			() => goodOutput("audio-truehd", "audio"),
			async (spec) => {
				running += 1;
				peak = Math.max(peak, running);
				order.push(basename(bindOf(spec)));
				await new Promise((r) => setTimeout(r, 5));
				running -= 1;
				return {};
			},
		);
		expect(await t.run().done).toMatchObject({ done: 3 });
		expect(order).toEqual(["C (2020)", "A (2020)", "B (2020)"]);
		expect(peak).toBe(1);
	});

	test("a movie changed since the scan is probed again; one that now plays is skipped", async () => {
		const t = setup();
		const m = t.seed("audio-truehd");
		writeFileSync(join(m.folder, "Movie (2020).mkv"), "");
		truncateSync(join(m.folder, "Movie (2020).mkv"), 3 * 1024 * 1024);
		t.converter(() => fixtureJson("h264-8bit"));
		const c = t.run();
		expect(await c.done).toMatchObject({ skipped: 1, done: 0 });
		expect(
			t.calls.some((x) => probedPath(x) === "Movie (2020)/Movie (2020).mkv"),
		).toBe(true);
		expect(t.ffmpegCalls()).toHaveLength(0);
		expect(t.store.get(m.id)).toMatchObject({
			status: "plays",
			size: 3 * 1024 * 1024,
		});
	});

	test("a movie that is gone fails its row and the queue goes on", async () => {
		const t = setup();
		const gone = t.seed("audio-truehd", "Gone (2020)");
		const ok = t.seed("audio-truehd", "Ok (2020)");
		rmSync(join(gone.folder, "Gone (2020).mkv"));
		t.converter(() => goodOutput("audio-truehd", "audio"));
		await t.run().done;
		expect(t.store.get(gone.id)).toMatchObject({
			status: "failed",
			statusDetail: "the movie is gone",
		});
		expect(t.store.get(ok.id)?.status).toBe("done");
	});

	test("a TV version that already exists marks the row done without ffmpeg", async () => {
		const t = setup();
		const m = t.seed("audio-truehd");
		writeFileSync(m.target, "x");
		t.converter(() => goodOutput("audio-truehd", "audio"));
		await t.run().done;
		expect(t.ffmpegCalls()).toHaveLength(0);
		expect(t.store.get(m.id)?.status).toBe("done");
	});

	test("a file with the final name that appears while ffmpeg runs is never overwritten", async () => {
		const t = setup();
		const m = t.seed("audio-truehd");
		t.converter(
			() => goodOutput("audio-truehd", "audio"),
			(spec) => {
				writeFileSync(
					join(bindOf(spec), "Movie (2020) - TV.mkv"),
					"someone else's",
				);
				return {};
			},
		);
		await t.run().done;
		expect(t.store.get(m.id)).toMatchObject({
			status: "failed",
			statusDetail: expect.stringMatching(/appeared/),
		});
		expect(files(m.folder)).toEqual([
			"Movie (2020) - TV.mkv",
			"Movie (2020).mkv",
		]);
		expect(statSync(m.target).size).toBe("someone else's".length);
	});

	test("a loose movie gets a TV version named after the movie", async () => {
		const t = setup();
		const file = join(root, "Loose.mkv");
		writeFileSync(file, "");
		truncateSync(file, 2 * 1024 * 1024);
		const st = statSync(file);
		const probe = fixtureProbe("audio-truehd");
		const row = t.store.upsert({
			stack: "jellyfin",
			bindHost: root,
			relPath: "Loose.mkv",
			size: st.size,
			mtimeMs: Math.floor(st.mtimeMs),
			probe,
			verdict: verdictOf(probe),
			status: "needs",
		});
		t.store.queue([row.id]);
		t.converter(() => goodOutput("audio-truehd", "audio"));
		await t.run().done;
		expect(existsSync(join(root, "Loose - TV.mkv"))).toBe(true);
		expect(dirname(join(root, "Loose - TV.mkv"))).toBe(root);
	});

	test("a row outside the stack's media folders is refused", async () => {
		const t = setup();
		const m = t.seed("audio-truehd");
		t.svc.mediaBinds = [
			{ host: "/somewhere/else", container: "/media", readOnly: false },
		];
		t.converter(() => goodOutput("audio-truehd", "audio"));
		await t.run().done;
		expect(t.ffmpegCalls()).toHaveLength(0);
		expect(t.store.get(m.id)?.status).toBe("failed");
	});
});

describe("sweepMedia", () => {
	test("queued and converting rows go back to needs and the labelled containers are removed", async () => {
		const t = setup();
		const a = t.seed("audio-truehd", "A (2020)");
		const b = t.seed("audio-truehd", "B (2020)");
		t.store.update(b.id, { status: "converting", progress: 0.3 });
		await sweepMedia(t.deps);
		expect(t.store.get(a.id)?.status).toBe("needs");
		expect(t.store.get(b.id)).toMatchObject({
			status: "needs",
			progress: null,
		});
		expect(t.removed).toEqual(["dev.neo.media=1"]);
	});

	describe("the .part files of neod's own conversions (owner decision: a restart deletes them)", () => {
		/** A failed row with a leftover .part written by the job `partJob`. */
		function leftover(
			t: ReturnType<typeof setup>,
			partJob: string,
			name = "Movie (2020)",
		) {
			const m = t.seed("audio-truehd", name, {
				queue: false,
				status: "failed",
			});
			writeFileSync(m.part, "partial");
			t.store.update(m.id, { partJob });
			t.respond((spec) => emulateFs(spec) ?? {});
			return m;
		}
		const rmCalls = (t: ReturnType<typeof setup>) =>
			t.calls.filter((c) => c.entrypoint === "/bin/rm");

		test("is removed in a container with rm -f -- /work/<name>, as the service user, and the row forgets the job", async () => {
			const t = setup();
			const m = leftover(t, "oldjobaaaaaa");
			await sweepParts(t.deps);
			expect(existsSync(m.part)).toBe(false);
			expect(existsSync(m.folder)).toBe(true);
			expect(t.store.get(m.id)?.partJob).toBeNull();
			const [rm, ...more] = rmCalls(t);
			expect(more).toEqual([]);
			expect(rm).toMatchObject({
				entrypoint: "/bin/rm",
				args: ["-f", "--", "/work/.Movie (2020) - TV.mkv.part"],
				user: "1000:1000",
				network: "none",
				image: t.svc.image,
				mounts: [
					{ source: m.folder, target: "/work", readOnly: false, type: "bind" },
				],
			});
		});

		test("leftover containers are removed first, so no ffmpeg still writes the file", async () => {
			const t = setup();
			leftover(t, "oldjobaaaaaa");
			const order: string[] = [];
			const removeLabelled = t.deps.docker.removeLabelled;
			t.deps.docker.removeLabelled = async (...a) => {
				order.push("containers");
				return removeLabelled(...a);
			};
			t.respond((spec) => {
				order.push(spec.entrypoint ?? "");
				return emulateFs(spec) ?? {};
			});
			await sweepMedia(t.deps);
			await sweepParts(t.deps);
			expect(order).toEqual(["containers", "/bin/rm"]);
		});

		test("a .part of a job that is not neod's conversion job stays", async () => {
			const t = setup();
			const m = leftover(t, "unknownjobaa");
			await sweepParts(t.deps);
			expect(existsSync(m.part)).toBe(true);
			expect(rmCalls(t)).toHaveLength(0);
			expect(t.store.get(m.id)?.partJob).toBe("unknownjobaa");
		});

		test("a row without a part_job never has anything removed, even when a .part is there", async () => {
			const t = setup();
			const m = t.seed("audio-truehd", "Movie (2020)", {
				queue: false,
				status: "failed",
			});
			writeFileSync(m.part, "someone else's");
			await sweepParts(t.deps);
			expect(existsSync(m.part)).toBe(true);
			expect(rmCalls(t)).toHaveLength(0);
		});

		test("a .part that is a link or a folder is left alone", async () => {
			const t = setup();
			const m = leftover(t, "oldjobaaaaaa");
			rmSync(m.part);
			symlinkSync(join(root, "elsewhere"), m.part);
			await sweepParts(t.deps);
			expect(lstatSync(m.part).isSymbolicLink()).toBe(true);
			expect(rmCalls(t)).toHaveLength(0);
			expect(t.store.get(m.id)?.partJob).toBe("oldjobaaaaaa");
		});

		test("a folder that is a link is not entered", async () => {
			const t = setup();
			const m = leftover(t, "oldjobaaaaaa");
			const real = join(root, "real");
			renameSync(m.folder, real);
			symlinkSync(real, m.folder);
			await sweepParts(t.deps);
			expect(existsSync(join(real, basename(m.part)))).toBe(true);
			expect(rmCalls(t)).toHaveLength(0);
		});

		test("a row outside the stack's media folders, or a stack without a service, keeps its file", async () => {
			const t = setup();
			const m = leftover(t, "oldjobaaaaaa");
			t.store.update(m.id, {});
			t.deps.serviceOf = async () => null;
			await sweepParts(t.deps);
			expect(existsSync(m.part)).toBe(true);
			t.deps.serviceOf = async () => ({ ...t.svc, mediaBinds: [] });
			await sweepParts(t.deps);
			expect(existsSync(m.part)).toBe(true);
			expect(rmCalls(t)).toHaveLength(0);
		});

		test("when the delete fails the row keeps its part_job for a later attempt, and the sweep does not throw", async () => {
			const t = setup();
			const m = leftover(t, "oldjobaaaaaa");
			t.respond(() => ({ code: 1, lines: ["rm: Permission denied"] }));
			await expect(sweepParts(t.deps)).resolves.toBeUndefined();
			expect(existsSync(m.part)).toBe(true);
			expect(t.store.get(m.id)?.partJob).toBe("oldjobaaaaaa");
		});

		test("a part_job whose file is already gone is cleared without a container", async () => {
			const t = setup();
			const m = leftover(t, "oldjobaaaaaa");
			rmSync(m.part);
			await sweepParts(t.deps);
			expect(t.store.get(m.id)?.partJob).toBeNull();
			expect(rmCalls(t)).toHaveLength(0);
		});

		describe("never delays neod's start, never loses ownership (I6)", () => {
			test("sweepMedia, the part neod's start waits for, does not touch the shares", async () => {
				const t = setup();
				const m = leftover(t, "oldjobaaaaaa");
				await sweepMedia(t.deps);
				expect(existsSync(m.part)).toBe(true);
				expect(rmCalls(t)).toHaveLength(0);
				expect(t.store.get(m.id)?.partJob).toBe("oldjobaaaaaa");
			});

			test("a share that is not mounted is not touched, and its ownership record stays for the next sweep", async () => {
				const t = setup();
				const m = leftover(t, "oldjobaaaaaa");
				let up = false;
				t.deps.shareReady = async () => up;
				await sweepParts(t.deps);
				expect(existsSync(m.part)).toBe(true);
				expect(rmCalls(t)).toHaveLength(0);
				expect(t.store.get(m.id)?.partJob).toBe("oldjobaaaaaa");
				up = true;
				await sweepParts(t.deps);
				expect(existsSync(m.part)).toBe(false);
				expect(t.store.get(m.id)?.partJob).toBeNull();
			});

			test("a share that never answers does not hold the sweep for longer than the bound", async () => {
				const t = setup();
				const m = leftover(t, "oldjobaaaaaa");
				t.deps.shareReady = () => new Promise<boolean>(() => {});
				await sweepParts(t.deps, 20);
				expect(existsSync(m.part)).toBe(true);
				expect(t.store.get(m.id)?.partJob).toBe("oldjobaaaaaa");
			});

			test("a share that fails its check is left alone", async () => {
				const t = setup();
				const m = leftover(t, "oldjobaaaaaa");
				t.deps.shareReady = async () => {
					throw new Error("stale file handle");
				};
				await expect(sweepParts(t.deps)).resolves.toBeUndefined();
				expect(existsSync(m.part)).toBe(true);
			});

			test("a row that became active after the sweep listed it keeps its .part", async () => {
				const t = setup();
				const m = leftover(t, "oldjobaaaaaa");
				// the owner queues the movie between the sweep's list and its delete
				t.deps.shareReady = async () => {
					t.store.queue([m.id]);
					return true;
				};
				await sweepParts(t.deps);
				expect(existsSync(m.part)).toBe(true);
				expect(rmCalls(t)).toHaveLength(0);
				expect(t.store.get(m.id)).toMatchObject({
					status: "queued",
					partJob: "oldjobaaaaaa",
				});
			});

			test("a row whose part_job changed meanwhile keeps its .part and its new part_job", async () => {
				const t = setup();
				const m = leftover(t, "oldjobaaaaaa");
				t.ownJobs.add("newerjobaaaa");
				t.deps.shareReady = async () => {
					t.store.update(m.id, { partJob: "newerjobaaaa" });
					return true;
				};
				await sweepParts(t.deps);
				expect(existsSync(m.part)).toBe(true);
				expect(rmCalls(t)).toHaveLength(0);
				expect(t.store.get(m.id)?.partJob).toBe("newerjobaaaa");
			});

			test("a loose movie on a mount point that shows nothing (share not there) keeps its part_job", async () => {
				const t = setup();
				const probe = fixtureProbe("audio-truehd");
				const row = t.store.upsert({
					stack: "jellyfin",
					bindHost: root,
					relPath: "Loose.mkv",
					size: 1,
					mtimeMs: 1,
					probe,
					verdict: verdictOf(probe),
					status: "failed",
				});
				t.store.update(row.id, { partJob: "oldjobaaaaaa" });
				await sweepParts(t.deps);
				expect(t.store.get(row.id)?.partJob).toBe("oldjobaaaaaa");
				// the share is back and shows the movie, and the .part is not there: confirmed gone
				writeFileSync(join(root, "Loose.mkv"), "");
				await sweepParts(t.deps);
				expect(t.store.get(row.id)?.partJob).toBeNull();
			});
		});
	});
});
