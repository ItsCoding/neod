import { z } from "zod";

// ffprobe JSON (`-print_format json -show_streams -show_format`) parsed into the few typed fields the TV check needs.
// ffprobe adds fields freely, so every object is passthrough and only what is used is read.

export type HdrKind = "sdr" | "hdr10" | "hlg";
/** `compat` is dv_bl_signal_compatibility_id. */
export interface DolbyVision {
	profile: number;
	compat: number | null;
}
export interface VideoInfo {
	index: number;
	codec: string;
	profile: string | null;
	bitDepth: number;
	chroma: "420" | "422" | "444" | "other";
	width: number;
	height: number;
	fps: number;
	bitrate: number | null;
	hdr: HdrKind;
	dv: DolbyVision | null;
	primaries: string | null;
	transfer: string | null;
	matrix: string | null;
	fieldOrder: string | null;
	/** Names of the muxer's statistics tags on the stream (BPS, NUMBER_OF_BYTES, ...), with their language suffix. */
	statTags: string[];
}
export interface AudioInfo {
	index: number;
	codec: string;
	profile: string | null;
	channels: number;
	language: string | null;
	title: string | null;
	isDefault: boolean;
	isForced: boolean;
	/** The stream's bit rate (ffprobe's, else the muxer's BPS tag), null when neither is there. */
	bitrate: number | null;
	statTags: string[];
}
export interface MediaProbe {
	container: string;
	durationSec: number;
	fileBitrate: number | null;
	/** The first video stream that is not an attached picture. */
	video: VideoInfo | null;
	audio: AudioInfo[];
	subtitleCount: number;
	/** The codec of each subtitle stream, in stream order (`mov_text` cannot be copied into Matroska). */
	subtitleCodecs: string[];
	/** The sum of the known bit rates of the subtitle streams (most have none). */
	subtitleBitrate: number;
	/** Attachment streams (fonts) and attached pictures (cover art). */
	attachmentCount: number;
	/** Video streams other than the main one (cover art is not counted). */
	otherVideoCount: number;
}

export class ProbeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ProbeError";
	}
}

const RawStream = z
	.object({
		index: z.number().int().nonnegative(),
		codec_type: z.string().optional(),
		codec_name: z.string().optional(),
		profile: z.string().optional(),
		width: z.number().optional(),
		height: z.number().optional(),
		pix_fmt: z.string().optional(),
		bits_per_raw_sample: z.union([z.string(), z.number()]).optional(),
		avg_frame_rate: z.string().optional(),
		r_frame_rate: z.string().optional(),
		bit_rate: z.union([z.string(), z.number()]).optional(),
		channels: z.number().optional(),
		color_primaries: z.string().optional(),
		color_transfer: z.string().optional(),
		color_space: z.string().optional(),
		field_order: z.string().optional(),
		tags: z.record(z.string(), z.unknown()).optional(),
		disposition: z.record(z.string(), z.unknown()).optional(),
		side_data_list: z.array(z.record(z.string(), z.unknown())).optional(),
	})
	.passthrough();
type RawStream = z.infer<typeof RawStream>;

const RawProbe = z
	.object({
		format: z
			.object({
				format_name: z.string(),
				duration: z.union([z.string(), z.number()]).optional(),
				bit_rate: z.union([z.string(), z.number()]).optional(),
			})
			.passthrough(),
		streams: z.array(RawStream),
	})
	.passthrough();

/** A positive number from a string or number; ffprobe writes "N/A" for the unknown. */
function num(v: unknown): number | null {
	const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
	return Number.isFinite(n) && n > 0 ? n : null;
}

function tag(s: RawStream, ...names: string[]): string | null {
	for (const n of names) {
		const v = s.tags?.[n];
		if (typeof v === "string" && v !== "") return v;
	}
	// tag names are case-insensitive in practice (ffprobe lower-cases some containers' keys)
	const lower = names.map((n) => n.toLowerCase());
	for (const [k, v] of Object.entries(s.tags ?? {}))
		if (lower.includes(k.toLowerCase()) && typeof v === "string" && v !== "")
			return v;
	return null;
}

const STATS_TAG =
	/^(?:BPS|DURATION|NUMBER_OF_FRAMES|NUMBER_OF_BYTES|_STATISTICS_[A-Z_]+)(?:-[A-Za-z0-9]{2,8})?$/i;

/** The statistics tags of a stream, by name. */
const statTags = (s: RawStream): string[] =>
	Object.keys(s.tags ?? {}).filter((k) => STATS_TAG.test(k));

function rate(v: string | undefined): number | null {
	if (!v) return null;
	const [a, b] = v.split("/");
	const n = Number(a);
	const d = b === undefined ? 1 : Number(b);
	if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0 || n <= 0)
		return null;
	return n / d;
}

function bitDepth(s: RawStream): number {
	const raw = num(s.bits_per_raw_sample);
	if (raw !== null) return raw;
	const f = s.pix_fmt ?? "";
	if (/p10|10le|10be/.test(f)) return 10;
	if (/p12|12le|12be/.test(f)) return 12;
	return 8;
}

function chroma(pixFmt: string | undefined): VideoInfo["chroma"] {
	const f = pixFmt ?? "";
	if (/(?:^|[^0-9])420|^nv12|^nv21|^p01[026]/.test(f)) return "420";
	if (/422|^nv16|^p21[026]/.test(f)) return "422";
	if (/444|^nv24|^p41[026]/.test(f)) return "444";
	return "other";
}

function hdrKind(transfer: string | undefined): HdrKind {
	if (transfer === "smpte2084") return "hdr10";
	if (transfer === "arib-std-b67") return "hlg";
	return "sdr";
}

function dolbyVision(s: RawStream): DolbyVision | null {
	for (const sd of s.side_data_list ?? []) {
		if (sd.side_data_type !== "DOVI configuration record") continue;
		const profile = num(sd.dv_profile);
		if (profile === null) continue;
		const compat = sd.dv_bl_signal_compatibility_id;
		return {
			profile,
			compat: typeof compat === "number" ? compat : null,
		};
	}
	return null;
}

function videoInfo(s: RawStream): VideoInfo {
	return {
		index: s.index,
		codec: s.codec_name ?? "unknown",
		profile: s.profile ?? null,
		bitDepth: bitDepth(s),
		chroma: chroma(s.pix_fmt),
		width: s.width ?? 0,
		height: s.height ?? 0,
		fps: rate(s.avg_frame_rate) ?? rate(s.r_frame_rate) ?? 0,
		bitrate: num(s.bit_rate) ?? num(tag(s, "BPS", "BPS-eng")),
		hdr: hdrKind(s.color_transfer),
		dv: dolbyVision(s),
		primaries: s.color_primaries ?? null,
		transfer: s.color_transfer ?? null,
		matrix: s.color_space ?? null,
		fieldOrder: s.field_order ?? null,
		statTags: statTags(s),
	};
}

function audioInfo(s: RawStream): AudioInfo {
	return {
		index: s.index,
		codec: s.codec_name ?? "unknown",
		profile: s.profile ?? null,
		channels: s.channels ?? 0,
		language: tag(s, "language"),
		title: tag(s, "title"),
		isDefault: s.disposition?.default === 1,
		isForced: s.disposition?.forced === 1,
		bitrate: num(s.bit_rate) ?? num(tag(s, "BPS", "BPS-eng")),
		statTags: statTags(s),
	};
}

const isAttachedPic = (s: RawStream) => s.disposition?.attached_pic === 1;

/**
 * The JSON document in what ffprobe printed. `json=compact=1` prints one line per section, so the document spans many lines: it
 * runs from the first line that is just `{` to the last line that is just `}`. ffprobe's own log lines (stderr is merged into the
 * same stream) start with `[` in column 0, where no JSON line does, and are dropped. Throws ProbeError when there is none.
 */
export function parseFfprobeOutput(text: string): MediaProbe {
	const lines = text
		.split(/\r?\n/)
		.filter((l) => !l.startsWith("["))
		.map((l) => l.trimEnd());
	const first = lines.findIndex((l) => l.startsWith("{"));
	let last = -1;
	for (let i = lines.length - 1; i >= 0; i--)
		if (lines[i]?.endsWith("}")) {
			last = i;
			break;
		}
	if (first < 0 || last < first)
		throw new ProbeError("ffprobe printed no result");
	let json: unknown;
	try {
		json = JSON.parse(lines.slice(first, last + 1).join("\n"));
	} catch {
		throw new ProbeError("ffprobe printed no readable result");
	}
	return parseProbe(json);
}

/** Throws ProbeError when the input is not ffprobe output with a format and a stream list. */
export function parseProbe(json: unknown): MediaProbe {
	const parsed = RawProbe.safeParse(json);
	if (!parsed.success) throw new ProbeError("not ffprobe output");
	const { format, streams } = parsed.data;
	const durationSec = num(format.duration);
	if (durationSec === null) throw new ProbeError("ffprobe gave no duration");
	const videos = streams.filter(
		(s) => s.codec_type === "video" && !isAttachedPic(s),
	);
	const main = videos[0];
	const subtitles = streams.filter((s) => s.codec_type === "subtitle");
	return {
		container: format.format_name,
		durationSec,
		fileBitrate: num(format.bit_rate),
		video: main ? videoInfo(main) : null,
		audio: streams.filter((s) => s.codec_type === "audio").map(audioInfo),
		subtitleCount: subtitles.length,
		subtitleCodecs: subtitles.map((s) => s.codec_name ?? "unknown"),
		subtitleBitrate: subtitles.reduce(
			(sum, s) => sum + (num(s.bit_rate) ?? num(tag(s, "BPS", "BPS-eng")) ?? 0),
			0,
		),
		attachmentCount: streams.filter(
			(s) =>
				s.codec_type === "attachment" ||
				(s.codec_type === "video" && isAttachedPic(s)),
		).length,
		otherVideoCount: Math.max(0, videos.length - 1),
	};
}
