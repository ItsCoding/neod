import { describe, expect, test } from "vitest";
import { fixtureProbe } from "./fixtures.js";
import { ProbeError, parseProbe } from "./probe.js";

describe("video fields per fixture", () => {
	const cases: [string, Record<string, unknown>][] = [
		[
			"av1-hdr10",
			{
				codec: "av1",
				bitDepth: 10,
				chroma: "420",
				width: 3840,
				height: 2160,
				hdr: "hdr10",
				dv: null,
				bitrate: 20_000_000,
				transfer: "smpte2084",
				primaries: "bt2020",
				matrix: "bt2020nc",
			},
		],
		["av1-hlg", { codec: "av1", hdr: "hlg", dv: null }],
		[
			"av1-dv-10-0",
			{ codec: "av1", hdr: "sdr", dv: { profile: 10, compat: 0 } },
		],
		["av1-dv-10-1", { hdr: "hdr10", dv: { profile: 10, compat: 1 } }],
		["av1-dv-10-2", { hdr: "sdr", dv: { profile: 10, compat: 2 } }],
		["av1-dv-10-4", { hdr: "hlg", dv: { profile: 10, compat: 4 } }],
		[
			"av1-sdr-8bit",
			{ bitDepth: 8, hdr: "sdr", height: 1080, fps: 24000 / 1001 },
		],
		["av1-sdr-10bit", { bitDepth: 10, hdr: "sdr" }],
		[
			"hevc-hdr10-40mbps",
			{ codec: "hevc", profile: "Main 10", bitrate: 40_000_000 },
		],
		// no stream bit_rate: the BPS tag stands in
		["hevc-hdr10-70mbps", { codec: "hevc", bitrate: 70_000_000, bitDepth: 10 }],
		["hevc-dv5", { dv: { profile: 5, compat: 0 }, hdr: "sdr" }],
		["hevc-dv7", { dv: { profile: 7, compat: 6 }, hdr: "hdr10" }],
		["hevc-dv81", { dv: { profile: 8, compat: 1 }, hdr: "hdr10" }],
		[
			"h264-8bit",
			{ codec: "h264", bitDepth: 8, chroma: "420", profile: "High" },
		],
		["h264-high10", { codec: "h264", bitDepth: 10, profile: "High 10" }],
		["vp9", { codec: "vp9", bitDepth: 8, fps: 30 }],
		["audio-truehd", { codec: "hevc", hdr: "hdr10" }],
		["cover-art", { codec: "hevc", index: 0, fieldOrder: "progressive" }],
	];
	test.each(cases)("%s", (name, expected) => {
		expect(fixtureProbe(name).video).toMatchObject(expected);
	});
});

describe("container, audio and the counts", () => {
	test("av1-hdr10: duration, bitrate, one audio, one subtitle", () => {
		const p = fixtureProbe("av1-hdr10");
		expect(p.container).toBe("matroska,webm");
		expect(p.durationSec).toBe(7200);
		expect(p.fileBitrate).toBe(22_000_000);
		expect(p.audio).toEqual([
			{
				index: 1,
				codec: "eac3",
				profile: null,
				channels: 6,
				language: "eng",
				title: "Surround",
				isDefault: true,
				isForced: false,
				bitrate: null,
				statTags: [],
			},
		]);
		expect(p.subtitleCount).toBe(1);
		expect(p.attachmentCount).toBe(0);
		expect(p.otherVideoCount).toBe(0);
	});

	test("TrueHD 7.1 next to AC3 5.1, with subtitles and a font", () => {
		const p = fixtureProbe("audio-truehd");
		expect(
			p.audio.map((a) => [a.index, a.codec, a.channels, a.isDefault]),
		).toEqual([
			[1, "truehd", 8, true],
			[2, "ac3", 6, false],
		]);
		expect(p.subtitleCount).toBe(2);
		expect(p.attachmentCount).toBe(1);
	});

	test("audio and subtitle bit rates: ffprobe's, else the muxer's BPS tag, else unknown", () => {
		const p = parseProbe({
			format: { format_name: "matroska,webm", duration: "10" },
			streams: [
				{ index: 0, codec_type: "video", codec_name: "hevc" },
				{
					index: 1,
					codec_type: "audio",
					codec_name: "dts",
					bit_rate: "1509000",
				},
				{
					index: 2,
					codec_type: "audio",
					codec_name: "truehd",
					tags: { "BPS-eng": "4500000" },
				},
				{ index: 3, codec_type: "audio", codec_name: "ac3" },
				{
					index: 4,
					codec_type: "subtitle",
					codec_name: "subrip",
					bit_rate: "100",
				},
				{ index: 5, codec_type: "subtitle", codec_name: "subrip" },
			],
		});
		expect(p.audio.map((a) => a.bitrate)).toEqual([1_509_000, 4_500_000, null]);
		expect(p.subtitleBitrate).toBe(100);
	});

	test("subtitle codecs and the muxer's statistics tags are recorded", () => {
		const p = parseProbe({
			format: { format_name: "mov,mp4", duration: "10" },
			streams: [
				{
					index: 0,
					codec_type: "video",
					codec_name: "h264",
					tags: {
						BPS: "1",
						"BPS-eng": "1",
						NUMBER_OF_BYTES: "9",
						_STATISTICS_TAGS: "BPS",
						language: "eng",
						title: "x",
					},
				},
				{ index: 1, codec_type: "subtitle", codec_name: "mov_text" },
				{ index: 2, codec_type: "subtitle", codec_name: "subrip" },
			],
		});
		expect(p.subtitleCodecs).toEqual(["mov_text", "subrip"]);
		expect(p.subtitleCount).toBe(2);
		expect(p.video?.statTags).toEqual([
			"BPS",
			"BPS-eng",
			"NUMBER_OF_BYTES",
			"_STATISTICS_TAGS",
		]);
	});

	test.each([
		["audio-flac71", "flac", 8],
		["audio-flac20", "flac", 2],
		["audio-opus", "opus", 2],
	])("%s", (name, codec, channels) => {
		expect(fixtureProbe(name).audio[0]).toMatchObject({ codec, channels });
	});

	test("DTS-HD MA and DTS:X stay `dts` with their profile", () => {
		const p = fixtureProbe("audio-dtshdma");
		expect(p.audio.map((a) => [a.codec, a.profile])).toEqual([
			["dts", "DTS-HD MA"],
			["dts", "DTS:X"],
		]);
	});

	test("cover art is not the main video: it counts as an attachment", () => {
		const p = fixtureProbe("cover-art");
		expect(p.video?.index).toBe(0);
		expect(p.otherVideoCount).toBe(0);
		expect(p.attachmentCount).toBe(1);
	});

	test("a file without video gives video: null", () => {
		const p = fixtureProbe("no-video");
		expect(p.video).toBeNull();
		expect(p.audio).toHaveLength(1);
	});

	test("a second real video stream counts as another video", () => {
		const p = parseProbe({
			format: { format_name: "matroska,webm", duration: "10" },
			streams: [
				{
					index: 0,
					codec_type: "video",
					codec_name: "hevc",
					width: 1920,
					height: 1080,
					pix_fmt: "yuv420p",
				},
				{
					index: 1,
					codec_type: "video",
					codec_name: "h264",
					width: 640,
					height: 360,
					pix_fmt: "yuv420p",
				},
			],
		});
		expect(p.video?.index).toBe(0);
		expect(p.otherVideoCount).toBe(1);
	});
});

describe("derived values", () => {
	const video = (extra: Record<string, unknown>) =>
		parseProbe({
			format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "60" },
			streams: [
				{
					index: 0,
					codec_type: "video",
					codec_name: "hevc",
					width: 1920,
					height: 1080,
					pix_fmt: "yuv420p",
					...extra,
				},
			],
		}).video;

	test("bit depth: raw sample bits win, then the pixel format", () => {
		expect(video({ pix_fmt: "yuv420p10le" })?.bitDepth).toBe(10);
		expect(video({ pix_fmt: "yuv420p12le" })?.bitDepth).toBe(12);
		expect(video({ pix_fmt: "p010le" })?.bitDepth).toBe(10);
		expect(video({ pix_fmt: "yuv420p" })?.bitDepth).toBe(8);
		expect(
			video({ pix_fmt: "yuv420p", bits_per_raw_sample: "10" })?.bitDepth,
		).toBe(10);
	});

	test("chroma from the pixel format", () => {
		expect(video({ pix_fmt: "yuv420p10le" })?.chroma).toBe("420");
		expect(video({ pix_fmt: "yuv422p" })?.chroma).toBe("422");
		expect(video({ pix_fmt: "yuv444p12le" })?.chroma).toBe("444");
		expect(video({ pix_fmt: "gbrp" })?.chroma).toBe("other");
	});

	test("fps from avg_frame_rate, then r_frame_rate", () => {
		expect(video({ avg_frame_rate: "30/1", r_frame_rate: "60/1" })?.fps).toBe(
			30,
		);
		expect(video({ avg_frame_rate: "0/0", r_frame_rate: "25/1" })?.fps).toBe(
			25,
		);
		expect(video({})?.fps).toBe(0);
	});

	test("bitrate: stream bit_rate, then BPS, then BPS-eng, else null", () => {
		expect(video({ bit_rate: "5000000", tags: { BPS: "1" } })?.bitrate).toBe(
			5_000_000,
		);
		expect(video({ tags: { BPS: "4000000" } })?.bitrate).toBe(4_000_000);
		expect(video({ tags: { "BPS-eng": "3000000" } })?.bitrate).toBe(3_000_000);
		expect(video({})?.bitrate).toBeNull();
		expect(video({ bit_rate: "N/A" })?.bitrate).toBeNull();
	});

	test("file bitrate is null when ffprobe has none", () => {
		const p = parseProbe({
			format: { format_name: "matroska,webm", duration: "10" },
			streams: [],
		});
		expect(p.fileBitrate).toBeNull();
		expect(p.video).toBeNull();
	});
});

describe("unusable input", () => {
	test.each([
		["an empty object", {}],
		["a string", "ffprobe: command not found"],
		["null", null],
		["missing streams", { format: { format_name: "x", duration: "1" } }],
		["missing format", { streams: [] }],
		[
			"a duration that is not a number",
			{ format: { format_name: "x", duration: "N/A" }, streams: [] },
		],
	])("%s throws ProbeError", (_n, input) => {
		expect(() => parseProbe(input)).toThrow(ProbeError);
	});
});
