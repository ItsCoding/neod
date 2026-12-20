import { describe, expect, test } from "vitest";
import {
	droppedSubtitles,
	type EncoderChoice,
	type TvFix,
	targetColour,
	tvVersionArgs,
} from "./ffmpeg-args.js";
import { fixtureProbe } from "./fixtures.js";
import type { MediaProbe } from "./probe.js";
import { verdictOf } from "./tv-profile.js";

const VAAPI: EncoderChoice = { kind: "vaapi", device: "/dev/dri/renderD128" };
const SOFT: EncoderChoice = { kind: "software-test" };

function build(
	fixture: string,
	encoder: EncoderChoice = VAAPI,
	probe: MediaProbe = fixtureProbe(fixture),
	inPath = "/work/Movie.mkv",
): string[] {
	const verdict = verdictOf(probe);
	if (verdict.kind !== "audio" && verdict.kind !== "video")
		throw new Error(`${fixture} needs no fix: ${verdict.kind}`);
	return tvVersionArgs({
		probe,
		verdict: verdict as TvFix,
		inPath,
		outPath: "/work/.Movie - TV.mkv.part",
		encoder,
	});
}
const after = (args: string[], flag: string, n = 1) => {
	const i = args.indexOf(flag);
	return i < 0 ? undefined : args.slice(i + 1, i + 1 + n);
};
const has = (args: string[], ...seq: string[]) =>
	args.some((_, i) => seq.every((s, k) => args[i + k] === s));

describe("common shape", () => {
	test("never overwrites, no stdin, progress on stdout, matroska, the .part path last", () => {
		const a = build("audio-truehd");
		expect(a.slice(0, 6)).toEqual([
			"-hide_banner",
			"-nostdin",
			"-n",
			"-progress",
			"pipe:1",
			"-nostats",
		]);
		expect(a.slice(-5)).toEqual([
			"-max_muxing_queue_size",
			"2048",
			"-f",
			"matroska",
			"/work/.Movie - TV.mkv.part",
		]);
		expect(has(a, "-i", "/work/Movie.mkv")).toBe(true);
	});

	test("maps the main video by index, every audio track, subtitles, attachments, chapters and metadata", () => {
		const a = build("audio-truehd");
		const maps = a.flatMap((x, i) => (x === "-map" ? [a[i + 1]] : []));
		expect(maps).toEqual([
			"0:0",
			"0:1",
			"0:2",
			"0:disp:attached_pic?",
			"0:s?",
			"0:t?",
		]);
		expect(after(a, "-map_chapters")).toEqual(["0"]);
		expect(after(a, "-map_metadata")).toEqual(["0"]);
	});

	test("a name that starts with a dash only ever appears as a /work path", () => {
		const a = build("audio-truehd", VAAPI, undefined, "/work/-rf.mkv");
		expect(a).toContain("/work/-rf.mkv");
		expect(a).not.toContain("-rf.mkv");
		// every argument that looks like a path or a file name starts with /work/
		for (const x of a)
			if (/\.(mkv|part|mp4)\b/.test(x))
				expect(x.startsWith("/work/")).toBe(true);
	});

	test("quotes, spaces and unicode in a name stay one argument", () => {
		const name = `/work/It's "a" é 日本 - 4K.mkv`;
		const a = build("audio-truehd", VAAPI, undefined, name);
		expect(a.filter((x) => x === name)).toHaveLength(1);
	});
});

describe("audio fix with the video copied", () => {
	test("TrueHD 7.1 becomes E-AC3 5.1 at 640k; the AC3 track is copied; no hardware flags", () => {
		const a = build("audio-truehd");
		expect(after(a, "-c")).toEqual(["copy"]);
		expect(a).not.toContain("-hwaccel");
		expect(a).not.toContain("-init_hw_device");
		expect(a).not.toContain("hevc_vaapi");
		// output audio 0 is the TrueHD, output audio 1 the AC3
		expect(has(a, "-c:a:0", "eac3")).toBe(true);
		expect(has(a, "-b:a:0", "640k")).toBe(true);
		expect(has(a, "-ac:a:0", "6")).toBe(true);
		expect(has(a, "-metadata:s:a:0", "title=TrueHD Atmos 7.1 (TV)")).toBe(true);
		expect(a.some((x) => x.startsWith("-c:a:1"))).toBe(false);
		expect(a.some((x) => x.startsWith("-b:a:1"))).toBe(false);
		// dispositions follow the source
		expect(has(a, "-disposition:a:0", "default")).toBe(true);
		expect(has(a, "-disposition:a:1", "0")).toBe(true);
	});

	test("FLAC 7.1 is downmixed to 5.1", () => {
		const a = build("audio-flac71");
		expect(has(a, "-c:a:0", "eac3")).toBe(true);
		expect(has(a, "-b:a:0", "640k")).toBe(true);
		expect(has(a, "-ac:a:0", "6")).toBe(true);
		// no title in the source: the codec name stands in
		expect(has(a, "-metadata:s:a:0", "title=FLAC (TV)")).toBe(true);
	});

	test("stereo Opus gets 256k and no channel change", () => {
		const a = build("audio-opus");
		expect(has(a, "-b:a:0", "256k")).toBe(true);
		expect(a.some((x) => x.startsWith("-ac:a:0"))).toBe(false);
		expect(has(a, "-metadata:s:a:0", "title=Stereo (TV)")).toBe(true);
	});

	test("5.1 and 6.0 audio is kept as is at 640k", () => {
		const p = fixtureProbe("audio-truehd");
		const six = {
			...p,
			audio: p.audio.map((x) =>
				x.codec === "truehd" ? { ...x, channels: 6 } : x,
			),
		};
		const a = build("x", VAAPI, six);
		expect(has(a, "-b:a:0", "640k")).toBe(true);
		expect(a.some((x) => x.startsWith("-ac:a:0"))).toBe(false);
	});

	test("a replaced audio track loses the source's statistics tags; a copied one keeps them; the video is not touched", () => {
		const p = fixtureProbe("audio-truehd");
		const tagged = {
			...p,
			audio: p.audio.map((x) => ({ ...x, statTags: ["BPS", "BPS-eng"] })),
		};
		const a = build("x", VAAPI, tagged);
		// track 0 is TrueHD (replaced), track 1 is AC3 (copied)
		expect(has(a, "-metadata:s:a:0", "BPS=")).toBe(true);
		expect(has(a, "-metadata:s:a:0", "BPS-eng=")).toBe(true);
		expect(a.some((x) => x === "-metadata:s:a:1")).toBe(false);
		expect(a.some((x) => x === "-metadata:s:v:0")).toBe(false);
	});

	test("MP4 mov_text subtitles become SRT in the MKV; other subtitles are copied", () => {
		const p = fixtureProbe("audio-opus");
		const mp4 = {
			...p,
			subtitleCount: 3,
			subtitleCodecs: ["mov_text", "subrip", "mov_text"],
		};
		const a = build("x", VAAPI, mp4);
		expect(has(a, "-c:s:0", "srt")).toBe(true);
		expect(a).not.toContain("-c:s:1");
		expect(has(a, "-c:s:2", "srt")).toBe(true);
		// after `-c copy`, so the specific option wins
		expect(a.indexOf("-c:s:0")).toBeGreaterThan(a.indexOf("copy"));
		// no -c:s option when no stream is mov_text
		expect(build("audio-opus").some((x) => x.startsWith("-c:s:"))).toBe(false);
	});

	test("forced and default flags are kept", () => {
		const p = fixtureProbe("audio-opus");
		const forced = {
			...p,
			audio: p.audio.map((x) => ({ ...x, isDefault: true, isForced: true })),
		};
		expect(
			has(build("x", VAAPI, forced), "-disposition:a:0", "default+forced"),
		).toBe(true);
		const forcedOnly = {
			...p,
			audio: p.audio.map((x) => ({ ...x, isDefault: false, isForced: true })),
		};
		expect(
			has(build("x", VAAPI, forcedOnly), "-disposition:a:0", "forced"),
		).toBe(true);
	});
});

describe("video fix", () => {
	test("AV1 HDR10 4K: software decode, upload, Main10, capped at 45/55 Mbit/s, HDR10 tags and SEI", () => {
		const a = build("av1-hdr10");
		expect(a).not.toContain("-hwaccel");
		expect(
			has(
				a,
				"-init_hw_device",
				"vaapi=va:/dev/dri/renderD128",
				"-filter_hw_device",
				"va",
			),
		).toBe(true);
		expect(a.indexOf("-init_hw_device")).toBeLessThan(a.indexOf("-i"));
		expect(has(a, "-filter:v:0", "format=p010le,hwupload")).toBe(true);
		expect(has(a, "-c:v:0", "hevc_vaapi")).toBe(true);
		expect(has(a, "-profile:v:0", "main10")).toBe(true);
		// 20 Mbit/s source: target 32, max 40, buffer 80
		expect(
			has(
				a,
				"-b:v:0",
				"32000000",
				"-maxrate:v:0",
				"40000000",
				"-bufsize:v:0",
				"80000000",
			),
		).toBe(true);
		expect(has(a, "-color_primaries:v:0", "bt2020")).toBe(true);
		expect(has(a, "-color_trc:v:0", "smpte2084")).toBe(true);
		expect(has(a, "-colorspace:v:0", "bt2020nc")).toBe(true);
		expect(has(a, "-sei:v:0", "hdr")).toBe(true);
		expect(after(a, "-c")).toEqual(["copy"]);
		// the source's E-AC3 passes: copied
		expect(a.some((x) => x.startsWith("-c:a:0"))).toBe(false);
	});

	test("AV1 HLG", () => {
		const a = build("av1-hlg");
		expect(has(a, "-color_trc:v:0", "arib-std-b67")).toBe(true);
		expect(has(a, "-color_primaries:v:0", "bt2020")).toBe(true);
		expect(has(a, "-colorspace:v:0", "bt2020nc")).toBe(true);
		expect(has(a, "-profile:v:0", "main10")).toBe(true);
	});

	test("AV1 SDR 8-bit becomes Main with nv12 and no HDR flags", () => {
		const a = build("av1-sdr-8bit");
		expect(has(a, "-profile:v:0", "main")).toBe(true);
		expect(has(a, "-filter:v:0", "format=nv12,hwupload")).toBe(true);
		expect(a).not.toContain("-sei:v:0");
		expect(has(a, "-color_trc:v:0", "bt709")).toBe(true);
	});

	test("AV1 SDR 10-bit stays 10-bit (Main10)", () => {
		expect(has(build("av1-sdr-10bit"), "-profile:v:0", "main10")).toBe(true);
	});

	test("H.264 High10 is decoded in software", () => {
		const a = build("h264-high10");
		expect(a).not.toContain("-hwaccel");
		expect(has(a, "-filter:v:0", "format=p010le,hwupload")).toBe(true);
		// the 5 Mbit/s source and 1080p: target 8, max 10
		expect(has(a, "-b:v:0", "8000000", "-maxrate:v:0", "10000000")).toBe(true);
	});

	test("HEVC at 70 Mbit/s is decoded on the GPU and capped", () => {
		const a = build("hevc-hdr10-70mbps");
		expect(
			has(
				a,
				"-hwaccel",
				"vaapi",
				"-hwaccel_device",
				"va",
				"-hwaccel_output_format",
				"vaapi",
			),
		).toBe(true);
		expect(a.indexOf("-hwaccel")).toBeLessThan(a.indexOf("-i"));
		expect(has(a, "-filter:v:0", "scale_vaapi=format=p010")).toBe(true);
		expect(
			has(
				a,
				"-b:v:0",
				"45000000",
				"-maxrate:v:0",
				"55000000",
				"-bufsize:v:0",
				"110000000",
			),
		).toBe(true);
	});

	test("the source's statistics tags are cleared on the re-encoded video (a stale BPS=70000000 would mislead the check and Jellyfin)", () => {
		const a = build("hevc-hdr10-70mbps");
		expect(has(a, "-metadata:s:v:0", "BPS=")).toBe(true);
		// a tag the source does not have is not mentioned
		expect(has(build("av1-hdr10"), "-metadata:s:v:0", "BPS=")).toBe(false);
		// every tag the probe saw, with its language suffix
		const p = fixtureProbe("hevc-hdr10-70mbps");
		const tagged = {
			...p,
			video: {
				...(p.video as NonNullable<MediaProbe["video"]>),
				statTags: ["BPS", "BPS-eng", "NUMBER_OF_BYTES-eng", "DURATION-fra"],
			},
		};
		const b = build("x", VAAPI, tagged);
		for (const t of ["BPS", "BPS-eng", "NUMBER_OF_BYTES-eng", "DURATION-fra"])
			expect(has(b, "-metadata:s:v:0", `${t}=`)).toBe(true);
	});

	test("Dolby Vision 8.1 and 10.1 follow the HDR10 base layer; 10.4 follows HLG; 10.2 is SDR", () => {
		const dv81 = verdictOf(fixtureProbe("hevc-dv81"));
		expect(dv81.kind).toBe("plays");
		const dv81Forced = tvVersionArgs({
			probe: { ...fixtureProbe("hevc-dv81"), audio: [] },
			verdict: { kind: "video", reasons: [], badAudio: [] },
			inPath: "/work/a.mkv",
			outPath: "/work/b",
			encoder: VAAPI,
		});
		expect(has(dv81Forced, "-color_trc:v:0", "smpte2084")).toBe(true);
		expect(has(dv81Forced, "-sei:v:0", "hdr")).toBe(true);
		expect(has(build("av1-dv-10-1"), "-color_trc:v:0", "smpte2084")).toBe(true);
		expect(has(build("av1-dv-10-4"), "-color_trc:v:0", "arib-std-b67")).toBe(
			true,
		);
		const sdr = build("av1-dv-10-2");
		expect(has(sdr, "-color_trc:v:0", "bt709")).toBe(true);
		expect(sdr).not.toContain("-sei:v:0");
	});

	test("a DV source whose stream carries no colour tags takes them from the base-layer signal", () => {
		const p = fixtureProbe("av1-dv-10-1");
		const bare = {
			...p,
			video: p.video && {
				...p.video,
				transfer: null,
				primaries: null,
				matrix: null,
				hdr: "sdr" as const,
			},
		};
		const a = build("x", VAAPI, bare);
		expect(has(a, "-color_trc:v:0", "smpte2084")).toBe(true);
		expect(has(a, "-color_primaries:v:0", "bt2020")).toBe(true);
	});

	test("the vaapi device is checked", () => {
		for (const device of [
			"renderD128",
			"/etc/passwd",
			"/dev/../etc/x",
			"/dev/dri/x y",
		])
			expect(() => build("av1-hdr10", { kind: "vaapi", device })).toThrow();
	});

	test("software-test: same colours, libx265, no hardware flags", () => {
		const a = build("av1-hdr10", SOFT);
		expect(has(a, "-c:v:0", "libx265")).toBe(true);
		expect(has(a, "-preset:v:0", "ultrafast")).toBe(true);
		expect(a).not.toContain("-init_hw_device");
		expect(a).not.toContain("-filter_hw_device");
		expect(a).not.toContain("-hwaccel");
		expect(a).not.toContain("-sei:v:0");
		expect(a.join(" ")).not.toContain("vaapi");
		expect(has(a, "-pix_fmt:v:0", "yuv420p10le")).toBe(true);
		const params = after(a, "-x265-params:v:0")?.[0] ?? "";
		expect(params).toContain("colorprim=bt2020");
		expect(params).toContain("transfer=smpte2084");
		expect(params).toContain("colormatrix=bt2020nc");
		expect(has(a, "-color_trc:v:0", "smpte2084")).toBe(true);
		expect(has(build("av1-sdr-8bit", SOFT), "-pix_fmt:v:0", "yuv420p")).toBe(
			true,
		);
	});
});

describe("targetColour", () => {
	test("by source", () => {
		expect(targetColour(fixtureProbe("av1-hdr10").video!)).toEqual({
			kind: "hdr10",
			primaries: "bt2020",
			transfer: "smpte2084",
			matrix: "bt2020nc",
			tenBit: true,
		});
		expect(targetColour(fixtureProbe("av1-sdr-8bit").video!)).toMatchObject({
			kind: "sdr",
			tenBit: false,
			transfer: "bt709",
		});
		expect(targetColour(fixtureProbe("av1-dv-10-2").video!).kind).toBe("sdr");
	});
});

describe("subtitles Matroska cannot hold (teletext, EIA-608 from a .ts)", () => {
	const ts = () => fixtureProbe("ts-teletext");

	test("droppedSubtitles lists them with their number among the source's subtitle streams", () => {
		expect(droppedSubtitles(ts())).toEqual([
			{ n: 0, codec: "dvb_teletext" },
			{ n: 2, codec: "eia_608" },
		]);
		expect(droppedSubtitles(fixtureProbe("audio-truehd"))).toEqual([]);
	});

	test("only the subtitle streams Matroska holds are mapped, and mov_text counts the output's streams", () => {
		const a = build("ts-teletext");
		const maps = a.flatMap((x, i) => (x === "-map" ? [a[i + 1]] : []));
		expect(maps).toContain("0:s:1");
		expect(maps).toContain("0:s:3");
		expect(maps).not.toContain("0:s?");
		expect(maps).not.toContain("0:s:0");
		expect(maps).not.toContain("0:s:2");
		// the output has subrip (s:0) and mov_text (s:1): the SRT conversion is for s:1
		expect(has(a, "-c:s:1", "srt")).toBe(true);
		expect(a).not.toContain("-c:s:3");
		expect(a).not.toContain("-c:s:0");
	});

	test("a source with only supported subtitles still maps them all with 0:s?", () => {
		expect(build("audio-truehd")).toContain("0:s?");
	});

	test("a source with only unsupported subtitles maps none", () => {
		const p = {
			...ts(),
			subtitleCount: 1,
			subtitleCodecs: ["dvb_teletext"],
		};
		const a = build("x", VAAPI, p);
		expect(a.some((x) => x === "0:s?" || x.startsWith("0:s:"))).toBe(false);
	});
});
