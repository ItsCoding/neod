import type { AudioInfo, MediaProbe, VideoInfo } from "./probe.js";
import {
	audioPasses,
	bitrateCaps,
	codecName,
	type Verdict,
} from "./tv-profile.js";

// The ffmpeg argument array of one TV version (spec: "The conversion job"). Everything is an array element: there is no shell
// anywhere, and every file reaches ffmpeg as a `/work/...` path, so no name can become an option. The output is written with
// `-n`, so ffmpeg itself refuses to overwrite a file that appeared in the meantime.

export type TvFix = Extract<Verdict, { kind: "audio" | "video" }>;
export type EncoderChoice =
	| { kind: "vaapi"; device: string }
	/** libx265 with no hardware: the real-ffmpeg test on a machine without a GPU. Never used by a job. */
	| { kind: "software-test" };

export interface TargetColour {
	kind: "sdr" | "hdr10" | "hlg";
	primaries: string;
	transfer: string;
	matrix: string;
	/** The output is Main10 (above 8-bit or HDR); otherwise Main. */
	tenBit: boolean;
}

// What a Dolby Vision file's base layer signals (dv_bl_signal_compatibility_id).
const DV_BASE: Record<number, TargetColour["kind"]> = {
	1: "hdr10",
	2: "sdr",
	4: "hlg",
	6: "hdr10",
};
const SDR_PRIMARIES = ["bt709", "bt470m", "bt470bg", "smpte170m", "smpte240m"];
const SDR_TRANSFER = [
	"bt709",
	"smpte170m",
	"bt470m",
	"bt470bg",
	"smpte240m",
	"iec61966-2-1",
];
const SDR_MATRIX = ["bt709", "bt470bg", "smpte170m", "smpte240m"];
const pick = (v: string | null, allowed: string[]) =>
	v !== null && allowed.includes(v) ? v : "bt709";

/** The colour description the output carries: BT.2020 + PQ or HLG for HDR, the source's own for SDR. */
export function targetColour(v: VideoInfo): TargetColour {
	const dvKind = v.dv?.compat != null ? DV_BASE[v.dv.compat] : undefined;
	const kind = dvKind ?? v.hdr;
	if (kind === "hdr10")
		return {
			kind,
			primaries: "bt2020",
			transfer: "smpte2084",
			matrix: "bt2020nc",
			tenBit: true,
		};
	if (kind === "hlg")
		return {
			kind,
			primaries: "bt2020",
			transfer: "arib-std-b67",
			matrix: "bt2020nc",
			tenBit: true,
		};
	const own = v.hdr === "sdr";
	return {
		kind: "sdr",
		primaries: pick(own ? v.primaries : null, SDR_PRIMARIES),
		transfer: pick(own ? v.transfer : null, SDR_TRANSFER),
		matrix: pick(own ? v.matrix : null, SDR_MATRIX),
		tenBit: v.bitDepth > 8,
	};
}

/** The GPU can decode this source (HEVC and VP9 up to 10-bit, 8-bit H.264, all 4:2:0); everything else is decoded on the CPU. */
function gpuDecodes(v: VideoInfo): boolean {
	if (v.chroma !== "420") return false;
	if (v.codec === "hevc" || v.codec === "vp9") return v.bitDepth <= 10;
	return v.codec === "h264" && v.bitDepth === 8;
}

/**
 * Removes the source stream's muxer statistics tags (BPS, NUMBER_OF_BYTES, ... as the probe saw them) from one *re-encoded*
 * output stream (`v:0`, `a:2`). They describe the stream as it was muxed: copied onto a new stream they would state the
 * source's bitrate for it. `-metadata KEY=` with an empty value removes the key.
 */
const clearStats = (spec: string, names: string[]): string[] =>
	names.flatMap((t) => [`-metadata:s:${spec}`, `${t}=`]);

/**
 * The subtitle codecs Matroska can hold (the muxer's codec tags), and `mov_text`, which becomes SRT. Anything else (DVB teletext
 * and EIA-608 closed captions from a broadcast `.ts`, bitmap formats of old containers) is refused by the muxer at the header
 * and would fail the whole conversion, so it is left out of the TV version; the source keeps it.
 */
const MKV_SUBTITLES = new Set([
	"subrip",
	"srt",
	"text",
	"ass",
	"ssa",
	"webvtt",
	"dvd_subtitle",
	"hdmv_pgs_subtitle",
	"hdmv_text_subtitle",
	"dvb_subtitle",
	"arib_caption",
	"mov_text",
]);

/** The subtitle streams a TV version leaves out: their number among the source's subtitle streams (from 0) and codec. */
export function droppedSubtitles(
	probe: Pick<MediaProbe, "subtitleCodecs">,
): { n: number; codec: string }[] {
	return probe.subtitleCodecs.flatMap((codec, n) =>
		MKV_SUBTITLES.has(codec) ? [] : [{ n, codec }],
	);
}

function audioArgs(a: AudioInfo, n: number, replace: boolean): string[] {
	const out: string[] = [];
	if (replace) {
		out.push(...clearStats(`a:${n}`, a.statTags));
		out.push(`-c:a:${n}`, "eac3");
		out.push(`-b:a:${n}`, a.channels > 2 ? "640k" : "256k");
		if (a.channels > 6) out.push(`-ac:a:${n}`, "6");
		out.push(
			`-metadata:s:a:${n}`,
			`title=${a.title ?? codecName(a.codec)} (TV)`,
		);
	}
	const flags = [a.isDefault ? "default" : "", a.isForced ? "forced" : ""]
		.filter(Boolean)
		.join("+");
	out.push(`-disposition:a:${n}`, flags || "0");
	return out;
}

function videoEncodeArgs(
	probe: MediaProbe,
	v: VideoInfo,
	encoder: EncoderChoice,
): { before: string[]; after: string[] } {
	const colour = targetColour(v);
	const caps = bitrateCaps(v, probe.fileBitrate);
	const colourFlags = [
		"-color_primaries:v:0",
		colour.primaries,
		"-color_trc:v:0",
		colour.transfer,
		"-colorspace:v:0",
		colour.matrix,
	];
	const rate = [
		"-b:v:0",
		String(caps.targetBps),
		"-maxrate:v:0",
		String(caps.maxBps),
		"-bufsize:v:0",
		String(caps.maxBps * 2),
	];
	if (encoder.kind === "software-test") {
		return {
			before: [],
			after: [
				"-c:v:0",
				"libx265",
				"-preset:v:0",
				"ultrafast",
				"-pix_fmt:v:0",
				colour.tenBit ? "yuv420p10le" : "yuv420p",
				"-x265-params:v:0",
				`colorprim=${colour.primaries}:transfer=${colour.transfer}:colormatrix=${colour.matrix}`,
				...rate,
				...colourFlags,
			],
		};
	}
	if (!/^\/dev\/[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(encoder.device))
		throw new Error("not a valid VA-API device path");
	if (encoder.device.split("/").includes(".."))
		throw new Error("not a valid VA-API device path");
	const hw = gpuDecodes(v);
	const fmt = colour.tenBit ? "p010" : "nv12";
	return {
		before: [
			"-init_hw_device",
			`vaapi=va:${encoder.device}`,
			"-filter_hw_device",
			"va",
			...(hw
				? [
						"-hwaccel",
						"vaapi",
						"-hwaccel_device",
						"va",
						"-hwaccel_output_format",
						"vaapi",
					]
				: []),
		],
		after: [
			"-filter:v:0",
			hw
				? `scale_vaapi=format=${fmt}`
				: `format=${fmt}${colour.tenBit ? "le" : ""},hwupload`,
			"-c:v:0",
			"hevc_vaapi",
			"-profile:v:0",
			colour.tenBit ? "main10" : "main",
			...rate,
			...colourFlags,
			...(colour.kind === "sdr" ? [] : ["-sei:v:0", "hdr"]),
		],
	};
}

export function tvVersionArgs(input: {
	probe: MediaProbe;
	verdict: TvFix;
	inPath: string;
	outPath: string;
	encoder: EncoderChoice;
}): string[] {
	const { probe, verdict, inPath, outPath, encoder } = input;
	const v = probe.video;
	if (!v) throw new Error("a TV version needs a video stream");
	const dropped = new Set(droppedSubtitles(probe).map((d) => d.n));
	const kept = probe.subtitleCodecs.flatMap((codec, n) =>
		dropped.has(n) ? [] : [{ n, codec }],
	);
	const encode = verdict.kind === "video";
	const video = encode ? videoEncodeArgs(probe, v, encoder) : null;
	return [
		"-hide_banner",
		"-nostdin",
		"-n",
		"-progress",
		"pipe:1",
		"-nostats",
		...(video?.before ?? []),
		"-i",
		inPath,
		"-map",
		`0:${v.index}`,
		...probe.audio.flatMap((a) => ["-map", `0:${a.index}`]),
		// cover art is a video stream with the attached_pic flag: copied with the rest
		"-map",
		"0:disp:attached_pic?",
		// every subtitle stream, or only the ones Matroska can hold when the source has others
		...(kept.length === probe.subtitleCodecs.length
			? ["-map", "0:s?"]
			: kept.flatMap(({ n }) => ["-map", `0:s:${n}`])),
		"-map",
		"0:t?",
		"-map_chapters",
		"0",
		"-map_metadata",
		"0",
		"-c",
		"copy",
		// MP4's text subtitles (mov_text) cannot go into Matroska: SRT keeps the text, language and flags
		// (`-c:s:N` counts the output's subtitle streams)
		...kept.flatMap(({ codec }, outN) =>
			codec === "mov_text" ? [`-c:s:${outN}`, "srt"] : [],
		),
		...(video ? clearStats("v:0", v.statTags) : []),
		...(video?.after ?? []),
		...probe.audio.flatMap((a, n) => audioArgs(a, n, !audioPasses(a))),
		// sparse subtitle streams next to a slow encoder would otherwise hit "Too many packets buffered" (Jellyfin uses 2048)
		"-max_muxing_queue_size",
		"2048",
		"-f",
		"matroska",
		outPath,
	];
}
