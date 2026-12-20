import { droppedSubtitles, type TvFix, targetColour } from "./ffmpeg-args.js";
import type { MediaProbe } from "./probe.js";
import { verdictOf } from "./tv-profile.js";

// The post-check (spec: "Safety"): the probe of the finished `.part` against the probe of the source. Only a pass is renamed to
// the final name.

export type CheckResult = { ok: true } | { ok: false; reason: string };

const fail = (reason: string): CheckResult => ({ ok: false, reason });

/**
 * The output as the TV's bitrate limit should see it: the limit is on the video, and an encoded MKV has no bitrate tag on its
 * video stream (the source's statistics tags are cleared), so the file's bitrate would include the copied audio and subtitles
 * (a 1080p movie with several lossless tracks is 10 Mbit/s over its video). The video's bitrate is then the file's bitrate minus
 * the known bitrates of the other streams. A stream with no known bitrate stays in the video's share, so the figure is an upper
 * bound and a result that is really too heavy is never let through.
 */
function videoJudged(output: MediaProbe): MediaProbe {
	const v = output.video;
	if (!v || v.bitrate !== null || output.fileBitrate === null) return output;
	const rest =
		output.audio.reduce((sum, a) => sum + (a.bitrate ?? 0), 0) +
		(output.subtitleBitrate ?? 0);
	return {
		...output,
		fileBitrate: null,
		video: { ...v, bitrate: Math.max(1, output.fileBitrate - rest) },
	};
}

export function checkOutput(
	source: MediaProbe,
	output: MediaProbe,
	verdict: TvFix,
): CheckResult {
	if (Math.abs(source.durationSec - output.durationSec) > 1)
		return fail(
			`the duration differs: the movie runs ${Math.round(source.durationSec)} s, the result ${Math.round(output.durationSec)} s`,
		);
	for (const [what, a, b] of [
		["audio tracks", source.audio.length, output.audio.length],
		// the ones Matroska cannot hold are left out of the TV version on purpose
		[
			"subtitle tracks",
			source.subtitleCount - droppedSubtitles(source).length,
			output.subtitleCount,
		],
		// Matroska may hold a cover as a picture track instead of an attachment: the two together must match
		[
			"attachments",
			source.attachmentCount,
			output.attachmentCount + output.otherVideoCount,
		],
	] as const)
		if (a !== b) return fail(`the result has ${b} ${what}, the movie has ${a}`);
	const sv = source.video;
	const ov = output.video;
	if (!sv || !ov) return fail("the result has no video stream");
	if (verdict.kind === "audio") {
		if (ov.codec !== sv.codec)
			return fail(`the video codec changed from ${sv.codec} to ${ov.codec}`);
		if (ov.width !== sv.width || ov.height !== sv.height)
			return fail(
				`the picture size changed from ${sv.width}x${sv.height} to ${ov.width}x${ov.height}`,
			);
	} else {
		const want = targetColour(sv);
		if (ov.codec !== "hevc")
			return fail(`the video codec is ${ov.codec}, not hevc`);
		const profile = want.tenBit ? "Main 10" : "Main";
		if (ov.profile !== profile)
			return fail(
				`the video profile is ${ov.profile ?? "unknown"}, not ${profile}`,
			);
		if (ov.width !== sv.width || ov.height !== sv.height)
			return fail(
				`the picture size changed from ${sv.width}x${sv.height} to ${ov.width}x${ov.height}`,
			);
		if (want.kind === "sdr") {
			if (ov.hdr !== "sdr")
				return fail(`the result is ${ov.hdr.toUpperCase()}, the movie is SDR`);
		} else {
			if (ov.transfer !== want.transfer)
				return fail(
					`the transfer characteristic is ${ov.transfer ?? "missing"}, not ${want.transfer}`,
				);
			if (ov.primaries !== want.primaries)
				return fail(
					`the colour primaries are ${ov.primaries ?? "missing"}, not ${want.primaries}`,
				);
		}
	}
	const plays = verdictOf(videoJudged(output));
	if (plays.kind !== "plays")
		return fail(
			`the TV would still not play the result: ${plays.reasons.join("; ")}`,
		);
	return { ok: true };
}
