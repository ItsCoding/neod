import { describe, expect, test } from "vitest";
import type { TvFix } from "./ffmpeg-args.js";
import { fixtureProbe } from "./fixtures.js";
import type { AudioInfo, MediaProbe, VideoInfo } from "./probe.js";
import { verdictOf } from "./tv-profile.js";
import { checkOutput } from "./verify.js";

const fix = (p: MediaProbe) => verdictOf(p) as TvFix;

// a good result of an audio fix: the same file with every failing track replaced by E-AC3 5.1
function audioResult(src: MediaProbe): MediaProbe {
	return {
		...src,
		audio: src.audio.map((a) =>
			a.codec === "truehd" ? { ...a, codec: "eac3", channels: 6 } : a,
		),
	};
}
// a good result of a video fix of av1-hdr10: HEVC Main 10, HDR10, under the limit
function videoResult(
	src: MediaProbe,
	over: Partial<VideoInfo> = {},
): MediaProbe {
	return {
		...src,
		video: {
			...(src.video as VideoInfo),
			codec: "hevc",
			profile: "Main 10",
			bitrate: 32_000_000,
			...over,
		},
	};
}

describe("audio fix (video copied)", () => {
	const src = fixtureProbe("audio-truehd");
	test("a good output passes", () => {
		expect(checkOutput(src, audioResult(src), fix(src))).toEqual({ ok: true });
	});
	test("duration off by more than a second names the duration", () => {
		const r = checkOutput(
			src,
			{ ...audioResult(src), durationSec: src.durationSec - 1.5 },
			fix(src),
		);
		expect(r).toMatchObject({ ok: false });
		expect(!r.ok && r.reason).toMatch(/duration/);
		expect(
			checkOutput(
				src,
				{ ...audioResult(src), durationSec: src.durationSec - 0.9 },
				fix(src),
			).ok,
		).toBe(true);
	});
	test.each([
		[
			"audio",
			(p: MediaProbe) => ({ ...p, audio: p.audio.slice(0, 1) }),
			/audio tracks/,
		],
		[
			"subtitle",
			(p: MediaProbe) => ({ ...p, subtitleCount: 0 }),
			/subtitle tracks/,
		],
		[
			"attachment",
			(p: MediaProbe) => ({ ...p, attachmentCount: 0 }),
			/attachments/,
		],
	])("a missing %s stream", (_n, change, re) => {
		const r = checkOutput(src, change(audioResult(src)), fix(src));
		expect(!r.ok && r.reason).toMatch(re);
	});
	test("a changed video codec or size", () => {
		const base = audioResult(src);
		const v = base.video as VideoInfo;
		const codec = checkOutput(
			src,
			{ ...base, video: { ...v, codec: "h264" } },
			fix(src),
		);
		expect(!codec.ok && codec.reason).toMatch(/codec/);
		const size = checkOutput(
			src,
			{ ...base, video: { ...v, width: 1920, height: 1080 } },
			fix(src),
		);
		expect(!size.ok && size.reason).toMatch(/picture size/);
	});
	test("an output the TV would still not play", () => {
		const r = checkOutput(src, src, fix(src));
		expect(!r.ok && r.reason).toMatch(/TV would still not play.*TrueHD/);
	});
	test("no video in the output", () => {
		const r = checkOutput(src, { ...audioResult(src), video: null }, fix(src));
		expect(!r.ok && r.reason).toMatch(/no video/);
	});
});

describe("video fix (encoded)", () => {
	const src = fixtureProbe("av1-hdr10");
	test("a good output passes", () => {
		expect(checkOutput(src, videoResult(src), fix(src))).toEqual({ ok: true });
	});
	test("an 8-bit SDR source expects Main", () => {
		const sdr = fixtureProbe("av1-sdr-8bit");
		expect(
			checkOutput(
				sdr,
				videoResult(sdr, { profile: "Main", bitDepth: 8 }),
				fix(sdr),
			),
		).toEqual({ ok: true });
		const wrong = checkOutput(
			sdr,
			videoResult(sdr, { profile: "Main 10", bitDepth: 10 }),
			fix(sdr),
		);
		expect(!wrong.ok && wrong.reason).toMatch(/profile/);
	});
	test.each([
		["codec", { codec: "av1" }, /codec/],
		["profile", { profile: "Main" }, /profile is Main, not Main 10/],
		["transfer", { transfer: "bt709", hdr: "sdr" as const }, /transfer/],
		["primaries", { primaries: "bt709" }, /primaries/],
		["size", { width: 1920, height: 1080 }, /picture size/],
	])("a wrong %s names the check", (_n, over, re) => {
		const r = checkOutput(src, videoResult(src, over), fix(src));
		expect(!r.ok && r.reason).toMatch(re);
	});
	test("a result above the TV's bitrate limit is not good enough", () => {
		const r = checkOutput(
			src,
			videoResult(src, { bitrate: 80_000_000 }),
			fix(src),
		);
		expect(!r.ok && r.reason).toMatch(/TV would still not play.*Mbit/);
	});
	test("a capped HEVC 70 Mbit/s source: the result is judged on its own bitrate, not the source's tag", () => {
		const src = fixtureProbe("hevc-hdr10-70mbps");
		expect(src.video?.bitrate).toBe(70_000_000);
		// a clean result: the statistics tag is gone, so the file's bitrate (45 Mbit/s video + audio) stands
		const clean: MediaProbe = {
			...src,
			fileBitrate: 46_000_000,
			video: {
				...(src.video as VideoInfo),
				profile: "Main 10",
				bitrate: null,
				statTags: [],
			},
		};
		expect(checkOutput(src, clean, fix(src))).toEqual({ ok: true });
		// a result that really is 70 Mbit/s still fails
		const heavy: MediaProbe = { ...clean, fileBitrate: 72_000_000 };
		const r = checkOutput(src, heavy, fix(src));
		expect(!r.ok && r.reason).toMatch(/7[12] Mbit/);
	});
	describe("the 1080p limit is judged on the video, not on the file (several lossless audio tracks)", () => {
		const src = fixtureProbe("h264-8bit");
		/** A 1080p HEVC result without a stream bitrate: its file holds the video plus `audioMbit` per audio track. */
		const result = (
			videoMbit: number,
			audio: Array<number | null>,
			subtitleMbit = 0,
		): MediaProbe => {
			const base = videoResult(src, {
				profile: "Main",
				bitDepth: 8,
				bitrate: null,
				width: 1920,
				height: 1080,
				hdr: "sdr",
				transfer: null,
				primaries: null,
			});
			const tracks = audio.map((b, i) => ({
				...(src.audio[0] as AudioInfo),
				index: i + 1,
				codec: "dts",
				bitrate: b === null ? null : b * 1_000_000,
			}));
			const known = audio.reduce<number>((s, b) => s + (b ?? 0), 0);
			return {
				...base,
				audio: tracks,
				subtitleCount: src.subtitleCount,
				subtitleBitrate: subtitleMbit * 1_000_000,
				fileBitrate: Math.round((videoMbit + known + subtitleMbit) * 1_000_000),
			};
		};
		const source: MediaProbe = {
			...src,
			audio: result(30, [6, 6]).audio,
			subtitleCount: src.subtitleCount,
		};
		const check = (out: MediaProbe) =>
			checkOutput(
				{ ...source, video: { ...(src.video as VideoInfo), height: 1080 } },
				out,
				{ kind: "video", reasons: [], badAudio: [] },
			);

		test("30 Mbit/s video with two 6 Mbit/s DTS-HD tracks (file 42 Mbit/s) passes", () => {
			expect(check(result(30, [6, 6]))).toEqual({ ok: true });
		});
		test("the same file with 45 Mbit/s of video still fails, on the video's bitrate", () => {
			const r = check(result(45, [6, 6]));
			expect(!r.ok && r.reason).toMatch(/45 Mbit/);
		});
		test("an audio track with no known bitrate is not taken off: the video is judged on the rest (an upper bound)", () => {
			expect(check(result(30, [6, null]))).toEqual({ ok: true });
			const r = check(result(41, [6, null]));
			expect(!r.ok && r.reason).toMatch(/41 Mbit/);
		});
		test("a known subtitle bitrate is taken off too", () => {
			expect(check(result(38, [1, 1], 3))).toEqual({ ok: true });
		});
		test("a stream bitrate, when ffprobe gives one, is used as it is", () => {
			const out = result(30, [6, 6]);
			const r = check({
				...out,
				video: { ...(out.video as VideoInfo), bitrate: 41_000_000 },
			});
			expect(!r.ok && r.reason).toMatch(/41 Mbit/);
		});
	});
	test("an HLG source expects the HLG transfer", () => {
		const hlg = fixtureProbe("av1-hlg");
		expect(
			checkOutput(
				hlg,
				videoResult(hlg, {
					transfer: "arib-std-b67",
					hdr: "hlg",
					bitrate: 20_000_000,
				}),
				fix(hlg),
			),
		).toEqual({ ok: true });
		const hdr10 = checkOutput(
			hlg,
			videoResult(hlg, {
				bitrate: 20_000_000,
				transfer: "smpte2084",
				hdr: "hdr10",
			}),
			fix(hlg),
		);
		expect(!hdr10.ok && hdr10.reason).toMatch(/transfer/);
	});
});

describe("subtitles Matroska cannot hold are left out on purpose", () => {
	const src = fixtureProbe("ts-teletext");
	// a good result of the audio fix: teletext and EIA-608 are gone, SubRip and the SRT of mov_text remain
	const good: MediaProbe = {
		...src,
		container: "matroska,webm",
		audio: src.audio.map((a) => ({ ...a, codec: "eac3", channels: 2 })),
		subtitleCount: 2,
		subtitleCodecs: ["subrip", "subrip"],
	};
	test("the check expects the source's count minus the dropped ones", () => {
		expect(checkOutput(src, good, fix(src))).toEqual({ ok: true });
	});
	test("a result that kept a dropped one, or lost another, still fails", () => {
		const r = checkOutput(src, { ...good, subtitleCount: 4 }, fix(src));
		expect(!r.ok && r.reason).toMatch(/4 subtitle tracks, the movie has 2/);
		const lost = checkOutput(src, { ...good, subtitleCount: 1 }, fix(src));
		expect(!lost.ok && lost.reason).toMatch(
			/1 subtitle tracks, the movie has 2/,
		);
	});
});
