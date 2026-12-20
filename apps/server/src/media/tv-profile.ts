import type { AudioInfo, MediaProbe, VideoInfo } from "./probe.js";

// The one fixed TV profile: an LG TV of the webOS 4.x generation (Jellyfin webOS app). The limits come from LG's webOS 4.0 format
// spec and jellyfin-web's device profile (docs/superpowers/specs/2026-11-27-tv-versions-design.md, "Facts"). A second TV would
// be a second object like this one; there is no editor.

const MBIT = 1_000_000;

export interface TvProfile {
	/** Tokens of ffprobe's `format_name` that the TV plays (MKV, MP4, TS). */
	containers: ReadonlySet<string>;
	videoCodecs: ReadonlySet<string>;
	/** Audio codecs that always pass; `pcm_*` passes as well. */
	audioCodecs: ReadonlySet<string>;
	/** FLAC passes only up to this many channels. */
	flacMaxChannels: number;
	maxWidth: number;
	maxHeight: number;
	maxFps: number;
	/** Video bitrate limits in bit/s; "4K" is wider than 1920 or taller than 1080. */
	limits: { hevc4k: number; h2644k: number; upTo1080p: number };
	/** Caps for the encode (the spec's "VBR with target ..."): target and max, per resolution class. */
	encodeCaps: {
		k4: { target: number; max: number };
		hd: { target: number; max: number };
	};
}

export const LG_WEBOS4: TvProfile = {
	containers: new Set(["matroska", "mov", "mp4", "mpegts"]),
	videoCodecs: new Set(["hevc", "h264", "vp9", "mpeg2video", "mpeg4"]),
	audioCodecs: new Set(["aac", "ac3", "eac3", "mp3", "mp2", "dts"]),
	flacMaxChannels: 2,
	maxWidth: 3840,
	maxHeight: 2160,
	maxFps: 60,
	limits: { hevc4k: 60 * MBIT, h2644k: 50 * MBIT, upTo1080p: 40 * MBIT },
	encodeCaps: {
		k4: { target: 45 * MBIT, max: 55 * MBIT },
		hd: { target: 30 * MBIT, max: 38 * MBIT },
	},
};

export type Verdict =
	| { kind: "plays" }
	| { kind: "audio"; reasons: string[]; badAudio: number[] }
	| { kind: "video"; reasons: string[]; badAudio: number[] }
	| { kind: "refused"; reasons: string[] };

const is4k = (v: VideoInfo) => v.width > 1920 || v.height > 1080;

const CODEC_NAMES: Record<string, string> = {
	av1: "AV1",
	hevc: "HEVC",
	h264: "H.264",
	vp9: "VP9",
	truehd: "TrueHD",
	mlp: "MLP",
	flac: "FLAC",
	opus: "Opus",
	vorbis: "Vorbis",
	eac3: "E-AC3",
	ac3: "AC3",
};
export const codecName = (c: string) => CODEC_NAMES[c] ?? c.toUpperCase();

export function audioPasses(a: AudioInfo, profile = LG_WEBOS4): boolean {
	if (a.codec === "flac") return a.channels <= profile.flacMaxChannels;
	return profile.audioCodecs.has(a.codec) || a.codec.startsWith("pcm_");
}

function audioReason(a: AudioInfo, ordinal: number): string {
	const what =
		a.codec === "flac"
			? `FLAC audio with ${a.channels} channels`
			: `${codecName(a.codec)} audio`;
	return `${what} (track ${ordinal})`;
}

function refusals(probe: MediaProbe, profile: TvProfile): string[] {
	const v = probe.video;
	if (!v) return ["No video stream"];
	const out: string[] = [];
	if (
		v.dv &&
		(v.dv.profile === 5 || (v.dv.profile === 10 && v.dv.compat === 0))
	)
		out.push(
			v.dv.profile === 5
				? "Dolby Vision profile 5 has no HDR10 base layer (needs a tone map, not built)"
				: "Dolby Vision profile 10.0 has no compatible base layer (needs a tone map, not built)",
		);
	if (v.width > profile.maxWidth || v.height > profile.maxHeight)
		out.push(
			`${v.width}x${v.height} is above the TV's ${profile.maxWidth}x${profile.maxHeight}`,
		);
	if (v.fps > profile.maxFps)
		out.push(
			`${Math.round(v.fps)} frames per second, above the TV's ${profile.maxFps}`,
		);
	return out;
}

function videoReasons(probe: MediaProbe, v: VideoInfo, p: TvProfile): string[] {
	const out: string[] = [];
	if (!p.videoCodecs.has(v.codec))
		out.push(
			`${codecName(v.codec)} video (the TV has no ${codecName(v.codec)} decoder)`,
		);
	if (v.chroma === "422" || v.chroma === "444")
		out.push(
			`${v.chroma === "422" ? "4:2:2" : "4:4:4"} chroma (the TV plays 4:2:0 only)`,
		);
	if (v.codec === "h264" && v.bitDepth > 8)
		out.push(`H.264 at ${v.bitDepth}-bit (the TV plays 8-bit H.264 only)`);
	if (v.codec === "hevc" && v.bitDepth > 10)
		out.push(`HEVC at ${v.bitDepth}-bit (the TV plays up to 10-bit)`);
	if (v.codec === "hevc" || v.codec === "h264") {
		const limit = !is4k(v)
			? p.limits.upTo1080p
			: v.codec === "hevc"
				? p.limits.hevc4k
				: p.limits.h2644k;
		const bps = v.bitrate ?? probe.fileBitrate;
		if (bps !== null && bps > limit)
			out.push(
				`${codecName(v.codec)} at ${Math.round(bps / MBIT)} Mbit/s, above the TV's ${Math.round(limit / MBIT)} Mbit/s`,
			);
	}
	return out;
}

function containerOk(probe: MediaProbe, p: TvProfile): boolean {
	return probe.container.split(",").some((t) => p.containers.has(t));
}

/**
 * LG's format list has VP9 in MKV only. ffprobe reports a WebM as "matroska,webm" like an MKV, so the file name tells them apart
 * (`fileName` is optional: the output of a conversion is always an `.mkv`).
 */
function vp9OutsideMkv(
	v: VideoInfo,
	probe: MediaProbe,
	fileName: string | undefined,
): string | null {
	if (v.codec !== "vp9") return null;
	if (fileName?.toLowerCase().endsWith(".webm")) return "WebM";
	const tokens = probe.container.split(",");
	return tokens.includes("matroska") ? null : (tokens[0] ?? "this");
}

/**
 * One verdict per file, with every reason. Refused wins over a video fix, a video fix over an audio fix. `fileName` (the movie's
 * file name) is only used to tell a WebM from an MKV.
 */
export function verdictOf(
	probe: MediaProbe,
	profile = LG_WEBOS4,
	fileName?: string,
): Verdict {
	const refused = refusals(probe, profile);
	const v = probe.video;
	if (refused.length > 0 || !v) return { kind: "refused", reasons: refused };
	const vr = videoReasons(probe, v, profile);
	const badAudio: number[] = [];
	const ar: string[] = [];
	probe.audio.forEach((a, i) => {
		if (audioPasses(a, profile)) return;
		badAudio.push(a.index);
		ar.push(audioReason(a, i + 1));
	});
	const reasons = [...vr, ...ar];
	if (!containerOk(probe, profile))
		reasons.push(
			`${probe.container.split(",")[0]} container (the TV plays MKV, MP4 or TS)`,
		);
	// VP9 itself plays, only in MKV: the cheapest fix is the remux into MKV, with every stream copied
	const outside = vp9OutsideMkv(v, probe, fileName);
	if (outside !== null)
		reasons.push(
			`VP9 in a ${outside} container (the TV plays VP9 only in MKV)`,
		);
	if (vr.length > 0) return { kind: "video", reasons, badAudio };
	// a container the TV cannot play is fixed by copying every stream into MKV: an "audio" fix with nothing to re-encode
	if (reasons.length > 0) return { kind: "audio", reasons, badAudio };
	return { kind: "plays" };
}

/**
 * The encode's bitrate target and maximum: target = min(1.6 x source, cap), max = min(2 x source, max cap). The source is the
 * video stream's bitrate, else the file's bitrate x 0.9, else unknown (the caps themselves). `capped` says the target cannot
 * keep the source's bitrate, so some detail is lost.
 */
export function bitrateCaps(
	video: VideoInfo,
	fileBitrate: number | null = null,
	profile = LG_WEBOS4,
): { targetBps: number; maxBps: number; capped: boolean } {
	const caps = is4k(video) ? profile.encodeCaps.k4 : profile.encodeCaps.hd;
	const src =
		video.bitrate ?? (fileBitrate !== null ? fileBitrate * 0.9 : null);
	if (src === null)
		return { targetBps: caps.target, maxBps: caps.max, capped: false };
	const targetBps = Math.round(Math.min(1.6 * src, caps.target));
	return {
		targetBps,
		maxBps: Math.round(Math.min(2 * src, caps.max)),
		capped: src > targetBps,
	};
}
