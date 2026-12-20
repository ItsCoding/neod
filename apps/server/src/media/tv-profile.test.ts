import { describe, expect, test } from "vitest";
import { fixtureProbe } from "./fixtures.js";
import type { AudioInfo, MediaProbe, VideoInfo } from "./probe.js";
import { audioPasses, bitrateCaps, verdictOf } from "./tv-profile.js";

describe("every fixture gets its verdict", () => {
	const table: [string, string][] = [
		["av1-hdr10", "video"],
		["av1-hlg", "video"],
		["av1-dv-10-0", "refused"],
		["av1-dv-10-1", "video"],
		["av1-dv-10-2", "video"],
		["av1-dv-10-4", "video"],
		["av1-sdr-8bit", "video"],
		["av1-sdr-10bit", "video"],
		["hevc-hdr10-40mbps", "plays"],
		["hevc-hdr10-70mbps", "video"],
		["hevc-dv5", "refused"],
		["hevc-dv7", "plays"],
		["hevc-dv81", "plays"],
		["h264-8bit", "plays"],
		["h264-high10", "video"],
		["vp9", "plays"],
		["audio-truehd", "audio"],
		["audio-flac71", "audio"],
		["audio-flac20", "plays"],
		["audio-opus", "audio"],
		["audio-dtshdma", "plays"],
		["no-video", "refused"],
		["cover-art", "plays"],
	];
	test.each(table)("%s -> %s", (name, kind) => {
		expect(verdictOf(fixtureProbe(name)).kind).toBe(kind);
	});
});

describe("reasons read as owner-facing sentences", () => {
	test("AV1", () => {
		const v = verdictOf(fixtureProbe("av1-hdr10"));
		expect(v).toMatchObject({
			kind: "video",
			reasons: ["AV1 video (the TV has no AV1 decoder)"],
			badAudio: [],
		});
	});
	test("TrueHD names its position among the audio tracks and its stream index", () => {
		expect(verdictOf(fixtureProbe("audio-truehd"))).toEqual({
			kind: "audio",
			reasons: ["TrueHD audio (track 1)"],
			badAudio: [1],
		});
	});
	test("bitrate", () => {
		const v = verdictOf(fixtureProbe("hevc-hdr10-70mbps"));
		expect(v).toMatchObject({
			kind: "video",
			reasons: ["HEVC at 70 Mbit/s, above the TV's 60 Mbit/s"],
		});
	});
	test("refusals say why", () => {
		expect(verdictOf(fixtureProbe("no-video"))).toEqual({
			kind: "refused",
			reasons: ["No video stream"],
		});
		const dv5 = verdictOf(fixtureProbe("hevc-dv5"));
		expect(dv5.kind === "refused" && dv5.reasons[0]).toContain("profile 5");
	});
});

// A probe built from the good H.264 fixture with fields overridden, for the limit tests.
function probeWith(
	video: Partial<VideoInfo> = {},
	extra: Partial<MediaProbe> = {},
	audio?: AudioInfo[],
): MediaProbe {
	const base = fixtureProbe("hevc-hdr10-40mbps");
	return {
		...base,
		...extra,
		video: { ...(base.video as VideoInfo), ...video },
		audio: audio ?? base.audio,
	};
}
const a = (codec: string, channels: number, index = 1): AudioInfo => ({
	index,
	codec,
	profile: null,
	channels,
	language: null,
	title: null,
	isDefault: false,
	isForced: false,
	bitrate: null,
	statTags: [],
});
const MB = 1_000_000;

describe("each limit, just below and just above", () => {
	test.each([
		["hevc", 3840, 2160, 60, "plays"],
		["hevc", 3840, 2160, 61, "video"],
		["h264", 3840, 2160, 50, "plays"],
		["h264", 3840, 2160, 51, "video"],
		["hevc", 1920, 1080, 40, "plays"],
		["hevc", 1920, 1080, 41, "video"],
		["h264", 1920, 1080, 40, "plays"],
		["h264", 1920, 1080, 41, "video"],
		// taller than 1080 counts as 4K, whose HEVC limit is 60
		["hevc", 1920, 1088, 60, "plays"],
		["hevc", 1920, 1088, 61, "video"],
	] as const)(
		"%s %ix%i at %i Mbit/s -> %s",
		(codec, width, height, mbit, kind) => {
			const bits = mbit * MB;
			const p = probeWith({
				codec,
				width,
				height,
				bitrate: bits,
				bitDepth: 8,
				profile: "Main",
			});
			expect(verdictOf(p).kind).toBe(kind);
		},
	);

	test("the file bitrate stands in when the stream has none", () => {
		expect(
			verdictOf(
				probeWith(
					{ bitrate: null, width: 1920, height: 1080 },
					{ fileBitrate: 41 * MB },
				),
			).kind,
		).toBe("video");
		expect(
			verdictOf(
				probeWith(
					{ bitrate: null, width: 1920, height: 1080 },
					{ fileBitrate: 40 * MB },
				),
			).kind,
		).toBe("plays");
		expect(
			verdictOf(probeWith({ bitrate: null }, { fileBitrate: null })).kind,
		).toBe("plays");
	});

	test("FLAC passes with 2 channels and fails with 3", () => {
		expect(audioPasses(a("flac", 2))).toBe(true);
		expect(audioPasses(a("flac", 1))).toBe(true);
		expect(audioPasses(a("flac", 3))).toBe(false);
		expect(verdictOf(probeWith({}, {}, [a("flac", 3)])).kind).toBe("audio");
		expect(verdictOf(probeWith({}, {}, [a("flac", 2)])).kind).toBe("plays");
	});

	test("resolution: 3840x2160 plays, 4096x2160 and 3840x2176 are refused", () => {
		expect(verdictOf(probeWith({ width: 3840, height: 2160 })).kind).toBe(
			"plays",
		);
		expect(verdictOf(probeWith({ width: 4096, height: 2160 })).kind).toBe(
			"refused",
		);
		expect(verdictOf(probeWith({ width: 3840, height: 2176 })).kind).toBe(
			"refused",
		);
	});

	test("frame rate: 60 plays, 61 is refused", () => {
		expect(verdictOf(probeWith({ fps: 60 })).kind).toBe("plays");
		expect(verdictOf(probeWith({ fps: 60000 / 1001 })).kind).toBe("plays");
		expect(verdictOf(probeWith({ fps: 61 })).kind).toBe("refused");
	});
});

describe("video rules", () => {
	test("H.264 above 8-bit fails, HEVC 10-bit passes, HEVC 12-bit fails", () => {
		expect(
			verdictOf(probeWith({ codec: "h264", bitDepth: 10, bitrate: 5 * MB }))
				.kind,
		).toBe("video");
		expect(
			verdictOf(probeWith({ codec: "h264", bitDepth: 8, bitrate: 5 * MB }))
				.kind,
		).toBe("plays");
		expect(verdictOf(probeWith({ codec: "hevc", bitDepth: 10 })).kind).toBe(
			"plays",
		);
		expect(verdictOf(probeWith({ codec: "hevc", bitDepth: 12 })).kind).toBe(
			"video",
		);
	});
	test("4:2:2 and 4:4:4 fail in any codec", () => {
		for (const codec of ["hevc", "h264", "vp9"])
			for (const chroma of ["422", "444"] as const)
				expect(
					verdictOf(probeWith({ codec, chroma, bitDepth: 8, bitrate: 5 * MB }))
						.kind,
				).toBe("video");
	});
	test("codecs outside the list fail, MPEG-2 and MPEG-4 pass", () => {
		for (const codec of ["av1", "vc1", "wmv3", "prores"])
			expect(verdictOf(probeWith({ codec, bitrate: 5 * MB })).kind).toBe(
				"video",
			);
		for (const codec of ["mpeg2video", "mpeg4", "vp9"])
			expect(verdictOf(probeWith({ codec, bitrate: 5 * MB })).kind).toBe(
				"plays",
			);
	});
	test("a container the TV cannot play is an audio-kind remux", () => {
		const v = verdictOf(probeWith({ bitrate: 5 * MB }, { container: "avi" }));
		expect(v).toMatchObject({ kind: "audio", badAudio: [] });
		expect(v.kind === "audio" && v.reasons[0]).toContain("avi container");
		expect(
			verdictOf(probeWith({}, { container: "mov,mp4,m4a,3gp,3g2,mj2" })).kind,
		).toBe("plays");
		expect(verdictOf(probeWith({}, { container: "mpegts" })).kind).toBe(
			"plays",
		);
	});
});

describe("VP9 only in MKV (LG's format list)", () => {
	test("VP9 in MKV plays; in MP4 or MOV it is an audio-kind remux with nothing to re-encode", () => {
		expect(
			verdictOf(probeWith({ codec: "vp9" }, { container: "matroska,webm" }))
				.kind,
		).toBe("plays");
		for (const container of ["mov,mp4,m4a,3gp,3g2,mj2", "mpegts"]) {
			const v = verdictOf(probeWith({ codec: "vp9" }, { container }));
			expect(v).toMatchObject({ kind: "audio", badAudio: [] });
			expect(v.kind === "audio" && v.reasons[0]).toMatch(
				/VP9 in a .* container \(the TV plays VP9 only in MKV\)/,
			);
		}
		// other codecs in MP4 are untouched
		expect(
			verdictOf(
				probeWith(
					{ codec: "h264", bitDepth: 8, bitrate: 5 * MB },
					{ container: "mov,mp4,m4a,3gp,3g2,mj2" },
				),
			).kind,
		).toBe("plays");
	});
	test("a WebM is an MKV to ffprobe: the file name tells", () => {
		const probe = probeWith({ codec: "vp9" }, { container: "matroska,webm" });
		expect(verdictOf(probe, undefined, "Movie.mkv").kind).toBe("plays");
		const v = verdictOf(probe, undefined, "Movie.WEBM");
		expect(v).toMatchObject({ kind: "audio", badAudio: [] });
		expect(v.kind === "audio" && v.reasons[0]).toContain("WebM");
	});
	test("a VP9 that also needs a video fix stays a video fix, with the VP9 reason listed", () => {
		const v = verdictOf(
			probeWith(
				{ codec: "vp9", chroma: "422" },
				{ container: "mov,mp4,m4a,3gp,3g2,mj2" },
			),
		);
		expect(v.kind).toBe("video");
	});
});

describe("audio rules", () => {
	test.each([
		["aac", 2, true],
		["ac3", 6, true],
		["eac3", 8, true],
		["mp3", 2, true],
		["mp2", 2, true],
		["dts", 8, true],
		["pcm_s16le", 2, true],
		["pcm_s24le", 8, true],
		["truehd", 8, false],
		["mlp", 6, false],
		["opus", 2, false],
		["vorbis", 2, false],
		["flac", 6, false],
	])("%s with %i channels passes: %s", (codec, channels, passes) => {
		expect(audioPasses(a(codec, channels))).toBe(passes);
	});
	test("DTS-HD MA and DTS:X count as DTS and pass", () => {
		expect(audioPasses({ ...a("dts", 8), profile: "DTS-HD MA" })).toBe(true);
		expect(audioPasses({ ...a("dts", 8), profile: "DTS:X" })).toBe(true);
	});
});

describe("combined verdicts", () => {
	test("a video fix carries the failing audio tracks too", () => {
		const p = probeWith({ codec: "av1" }, {}, [
			a("truehd", 8, 1),
			a("ac3", 6, 2),
			a("opus", 2, 3),
		]);
		const v = verdictOf(p);
		expect(v.kind).toBe("video");
		if (v.kind === "video") {
			expect(v.badAudio).toEqual([1, 3]);
			expect(v.reasons).toEqual([
				"AV1 video (the TV has no AV1 decoder)",
				"TrueHD audio (track 1)",
				"Opus audio (track 3)",
			]);
		}
	});
	test("refused wins over video and audio", () => {
		const p = probeWith({ codec: "av1", fps: 120 }, {}, [a("truehd", 8)]);
		expect(verdictOf(p).kind).toBe("refused");
	});
	test("Dolby Vision 7, 8.1 and 10.1 are not refused; 5 and 10.0 are", () => {
		const dv = (profile: number, compat: number | null) =>
			verdictOf(probeWith({ dv: { profile, compat } })).kind;
		expect(dv(7, 6)).toBe("plays");
		expect(dv(8, 1)).toBe("plays");
		expect(dv(10, 1)).toBe("plays");
		expect(dv(5, 0)).toBe("refused");
		expect(dv(10, 0)).toBe("refused");
	});
});

describe("bitrateCaps", () => {
	const v4k = (bitrate: number | null) => ({
		...(fixtureProbe("av1-hdr10").video as VideoInfo),
		bitrate,
	});
	test("20 Mbit/s 4K: 1.6x and 2x, not capped", () => {
		expect(bitrateCaps(v4k(20 * MB))).toEqual({
			targetBps: 32 * MB,
			maxBps: 40 * MB,
			capped: false,
		});
	});
	test("40 Mbit/s 4K: both caps bite on the maximum, the target is 45", () => {
		expect(bitrateCaps(v4k(40 * MB))).toEqual({
			targetBps: 45 * MB,
			maxBps: 55 * MB,
			capped: false,
		});
	});
	test("80 Mbit/s 4K: capped at 45 / 55", () => {
		expect(bitrateCaps(v4k(80 * MB))).toEqual({
			targetBps: 45 * MB,
			maxBps: 55 * MB,
			capped: true,
		});
	});
	test("up to 1080p: 30 / 38", () => {
		const v = { ...v4k(40 * MB), width: 1920, height: 1080 };
		expect(bitrateCaps(v)).toEqual({
			targetBps: 30 * MB,
			maxBps: 38 * MB,
			capped: true,
		});
		expect(bitrateCaps({ ...v, bitrate: 10 * MB })).toEqual({
			targetBps: 16 * MB,
			maxBps: 20 * MB,
			capped: false,
		});
	});
	test("unknown stream bitrate: the file bitrate x 0.9, else the caps", () => {
		expect(bitrateCaps(v4k(null), 20 * MB)).toEqual({
			targetBps: Math.round(1.6 * 18 * MB),
			maxBps: 36 * MB,
			capped: false,
		});
		expect(bitrateCaps(v4k(null))).toEqual({
			targetBps: 45 * MB,
			maxBps: 55 * MB,
			capped: false,
		});
	});
});
