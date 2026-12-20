import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, test } from "vitest";
import { type TvFix, tvVersionArgs } from "./ffmpeg-args.js";
import { type MediaProbe, parseFfprobeOutput } from "./probe.js";
import { verdictOf } from "./tv-profile.js";
import { checkOutput } from "./verify.js";

// The real run (docs/superpowers/specs/2026-11-27-tv-versions-design.md, "Testing"): short clips made with the machine's own
// ffmpeg, converted with the argument builder (libx265 in place of the VA-API encoder), checked with the post-check. Skipped
// where ffmpeg, ffprobe or the encoders are missing. Only temp files are touched.

const run = promisify(execFile);
const BIG = { maxBuffer: 64 * 1024 * 1024 };

function haveTools(): boolean {
	try {
		execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
		const encoders = execFileSync("ffmpeg", ["-hide_banner", "-encoders"], {
			encoding: "utf8",
		});
		return ["libsvtav1", "libx265", "libx264", "libopus", "flac"].every((e) =>
			encoders.includes(` ${e} `),
		);
	} catch {
		return false;
	}
}
const available = haveTools();

const dir = available ? mkdtempSync(join(tmpdir(), "neo-real-ffmpeg-")) : "";
afterAll(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
});

/** ffprobe's output exactly as the product asks for it (run.ts); parsed with the product's own parser. */
async function ffprobeText(file: string): Promise<string> {
	const { stdout } = await run(
		"ffprobe",
		[
			"-v",
			"error",
			"-print_format",
			"json=compact=1",
			"-show_streams",
			"-show_format",
			"-show_chapters",
			file,
		],
		BIG,
	);
	return stdout;
}
const probe = async (file: string): Promise<MediaProbe> =>
	parseFfprobeOutput(await ffprobeText(file));

/** The raw streams of a file (tags, dispositions): what the typed probe does not keep. */
async function rawStreams(file: string): Promise<
	{
		codec_type: string;
		codec_name: string;
		tags?: Record<string, string>;
		disposition?: Record<string, number>;
	}[]
> {
	return JSON.parse(await ffprobeText(file)).streams;
}

/** The product's arguments with the container's /work/ folder swapped for the temp folder (test only). */
const onHost = (args: string[]): string[] =>
	args.map((a) =>
		a.startsWith("/work/") ? join(dir, a.slice("/work/".length)) : a,
	);

/** MD5 of the packets of the first video stream, whatever the container. */
async function videoMd5(file: string): Promise<string> {
	const { stdout } = await run(
		"ffmpeg",
		[
			"-v",
			"error",
			"-i",
			file,
			"-map",
			"0:v:0",
			"-c",
			"copy",
			"-f",
			"md5",
			"-",
		],
		BIG,
	);
	return stdout.trim();
}

async function convert(
	name: string,
	source: MediaProbe,
	verdict: TvFix,
	ext = "mkv",
): Promise<MediaProbe> {
	const args = tvVersionArgs({
		probe: source,
		verdict,
		inPath: `/work/${name}.${ext}`,
		outPath: `/work/.${name} - TV.mkv.part`,
		encoder: { kind: "software-test" },
	});
	await run("ffmpeg", onHost(args), BIG);
	return probe(join(dir, `.${name} - TV.mkv.part`));
}

describe.skipIf(!available)("real ffmpeg, both fixes", () => {
	test("AV1 10-bit HDR10 with 5.1 FLAC and an SRT subtitle: a video fix that keeps everything else and plays on the TV", async () => {
		writeFileSync(
			join(dir, "sub.srt"),
			"1\n00:00:00,000 --> 00:00:02,000\nHello\n\n",
		);
		await run(
			"ffmpeg",
			[
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=640x360:rate=24:duration=3",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=440:duration=3",
				"-i",
				join(dir, "sub.srt"),
				"-map",
				"0:v",
				"-map",
				"1:a",
				"-map",
				"2:s",
				"-c:v",
				"libsvtav1",
				"-preset",
				"12",
				"-pix_fmt",
				"yuv420p10le",
				// libsvtav1 takes the colour description from its own parameters (BT.2020, PQ)
				"-svtav1-params",
				"color-primaries=9:transfer-characteristics=16:matrix-coefficients=9",
				"-c:a",
				"flac",
				"-ac",
				"6",
				"-metadata:s:a:0",
				"title=Surround",
				"-metadata:s:a:0",
				"language=eng",
				"-c:s",
				"srt",
				join(dir, "Av1 Movie (2024).mkv"),
			],
			BIG,
		);
		const source = await probe(join(dir, "Av1 Movie (2024).mkv"));
		expect(source.video).toMatchObject({
			codec: "av1",
			bitDepth: 10,
			hdr: "hdr10",
		});
		expect(source.audio[0]).toMatchObject({ codec: "flac", channels: 6 });
		const verdict = verdictOf(source);
		expect(verdict.kind).toBe("video");
		if (verdict.kind !== "video") return;
		expect(verdict.badAudio).toEqual([source.audio[0]?.index]);

		const out = await convert("Av1 Movie (2024)", source, verdict);
		expect(out.video).toMatchObject({
			codec: "hevc",
			profile: "Main 10",
			transfer: "smpte2084",
			primaries: "bt2020",
			width: 640,
			height: 360,
		});
		// the 6-channel FLAC became E-AC3 5.1 at the same place, with the title and language kept
		expect(out.audio).toHaveLength(1);
		expect(out.audio[0]).toMatchObject({
			codec: "eac3",
			channels: 6,
			language: "eng",
			title: "Surround (TV)",
		});
		expect(out.subtitleCount).toBe(1);
		expect(checkOutput(source, out, verdict)).toEqual({ ok: true });
		expect(verdictOf(out).kind).toBe("plays");
	}, 180_000);

	test("H.264 8-bit with Opus stereo: an audio fix that copies the video bit for bit", async () => {
		await run(
			"ffmpeg",
			[
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=640x360:rate=24:duration=3",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=330:duration=3",
				"-map",
				"0:v",
				"-map",
				"1:a",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				"-c:a",
				"libopus",
				"-ac",
				"2",
				join(dir, "H264 Movie (2023).mkv"),
			],
			BIG,
		);
		const source = await probe(join(dir, "H264 Movie (2023).mkv"));
		const verdict = verdictOf(source);
		expect(verdict.kind).toBe("audio");
		if (verdict.kind !== "audio") return;

		const out = await convert("H264 Movie (2023)", source, verdict);
		expect(out.audio[0]).toMatchObject({ codec: "eac3", channels: 2 });
		expect(out.video).toMatchObject({ codec: "h264", width: 640, height: 360 });
		expect(checkOutput(source, out, verdict)).toEqual({ ok: true });
		expect(verdictOf(out).kind).toBe("plays");
		// the video packets are identical
		expect(await videoMd5(join(dir, ".H264 Movie (2023) - TV.mkv.part"))).toBe(
			await videoMd5(join(dir, "H264 Movie (2023).mkv")),
		);
	}, 120_000);

	test("an MP4 with cover art and Opus audio: the cover goes with it and the check passes", async () => {
		await run(
			"ffmpeg",
			[
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=320x180:rate=24:duration=2",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=330:duration=2",
				"-f",
				"lavfi",
				"-i",
				"color=c=red:s=100x100:d=1",
				"-map",
				"0:v",
				"-map",
				"1:a",
				"-map",
				"2:v",
				"-c:v:0",
				"libx264",
				"-pix_fmt:v:0",
				"yuv420p",
				"-c:v:1",
				"mjpeg",
				"-c:a",
				"libopus",
				"-disposition:v:1",
				"attached_pic",
				join(dir, "Cover Movie (2022).mp4"),
			],
			BIG,
		);
		const source = await probe(join(dir, "Cover Movie (2022).mp4"));
		expect(source.attachmentCount).toBe(1);
		expect(source.otherVideoCount).toBe(0);
		const verdict = verdictOf(source);
		expect(verdict.kind).toBe("audio");
		if (verdict.kind !== "audio") return;
		const out = await convert("Cover Movie (2022)", source, verdict, "mp4");
		expect(out.container).toContain("matroska");
		expect(out.attachmentCount + out.otherVideoCount).toBe(1);
		expect(checkOutput(source, out, verdict)).toEqual({ ok: true });
	}, 120_000);

	test("a source with mkvmerge-style statistics tags (BPS=70 Mbit/s): the re-encoded video carries none of them and passes the check", async () => {
		await run(
			"ffmpeg",
			[
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=640x360:rate=24:duration=2",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=330:duration=2",
				"-map",
				"0:v",
				"-map",
				"1:a",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				"-c:a",
				"aac",
				"-metadata:s:v:0",
				"BPS=70000000",
				"-metadata:s:v:0",
				"BPS-eng=70000000",
				"-metadata:s:v:0",
				"NUMBER_OF_BYTES=1000000000",
				"-metadata:s:v:0",
				"language=eng",
				join(dir, "Tagged Movie (2021).mkv"),
			],
			BIG,
		);
		const source = await probe(join(dir, "Tagged Movie (2021).mkv"));
		// the tag is what the probe reads as the source's bitrate: 70 Mbit/s H.264 at 640x360 is above the TV's 40
		expect(source.video?.bitrate).toBe(70_000_000);
		expect(source.video?.statTags).toEqual(
			expect.arrayContaining(["BPS", "BPS-eng", "NUMBER_OF_BYTES"]),
		);
		const verdict = verdictOf(source);
		expect(verdict.kind).toBe("video");
		if (verdict.kind !== "video") return;

		const out = await convert("Tagged Movie (2021)", source, verdict);
		const streams = await rawStreams(
			join(dir, ".Tagged Movie (2021) - TV.mkv.part"),
		);
		const tags = streams.find((s) => s.codec_type === "video")?.tags ?? {};
		for (const k of Object.keys(tags))
			expect(k).not.toMatch(/^(BPS|NUMBER_OF_BYTES)/);
		// the language is not a statistics tag: kept
		expect(tags.language).toBe("eng");
		// so the output is judged on its real bitrate (a few hundred kbit/s), not 70 Mbit/s
		expect(out.video?.bitrate ?? out.fileBitrate).toBeLessThan(10_000_000);
		expect(checkOutput(source, out, verdict)).toEqual({ ok: true });
		expect(verdictOf(out).kind).toBe("plays");
	}, 120_000);

	test("an MP4 with a mov_text subtitle and Opus audio: the subtitle becomes SRT in the MKV with its language and flag", async () => {
		writeFileSync(
			join(dir, "mp4sub.srt"),
			"1\n00:00:00,000 --> 00:00:01,500\nBonjour\n\n",
		);
		await run(
			"ffmpeg",
			[
				"-v",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc2=size=320x180:rate=24:duration=2",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=330:duration=2",
				"-i",
				join(dir, "mp4sub.srt"),
				"-map",
				"0:v",
				"-map",
				"1:a",
				"-map",
				"2:s",
				"-c:v",
				"libx264",
				"-pix_fmt",
				"yuv420p",
				"-c:a",
				"libopus",
				"-c:s",
				"mov_text",
				"-metadata:s:s:0",
				"language=fra",
				"-disposition:s:0",
				"default",
				join(dir, "Mp4 Sub Movie (2020).mp4"),
			],
			BIG,
		);
		const source = await probe(join(dir, "Mp4 Sub Movie (2020).mp4"));
		expect(source.subtitleCodecs).toEqual(["mov_text"]);
		const verdict = verdictOf(source);
		expect(verdict.kind).toBe("audio");
		if (verdict.kind !== "audio") return;

		const out = await convert("Mp4 Sub Movie (2020)", source, verdict, "mp4");
		expect(out.subtitleCodecs).toEqual(["subrip"]);
		const sub = (
			await rawStreams(join(dir, ".Mp4 Sub Movie (2020) - TV.mkv.part"))
		).find((s) => s.codec_type === "subtitle");
		expect(sub?.tags?.language).toBe("fra");
		expect(sub?.disposition?.default).toBe(1);
		expect(checkOutput(source, out, verdict)).toEqual({ ok: true });
	}, 120_000);
});
