// The releases an update skips: everything the channel has between the running version and the offered one. Their notes are
// shown only from a manifest that passed the checks the offer's own passes (`feed.ts`); one that did not is listed without
// notes. They are loaded after the offer is there: a load that fails, or never ends, leaves its release unchecked.
import {
	compareRelease,
	NEO_RELEASE,
	type NeoSkippedRelease,
	type ReleaseChannel,
} from "@neo/shared";

/** How many manifests are loaded at a time, and how long all of them together may take. */
const AT_ONCE = 4;
const ALL_WITHIN_MS = 20_000;

/** A release of the feed's list that may have been skipped. */
export interface SkippedRef {
	version: string;
	channel: ReleaseChannel;
	/** Null when the release has no manifest or no signature for this host. */
	urls: { manifest: string; signature: string } | null;
}

export interface ProvenNotes {
	published: string;
	security: boolean;
	notes: string;
}

/**
 * The releases above `running` (null: all of them) and below `below`, newest first by the version rules, within the limits.
 * Releases and betas are all listed: their notes are written for a reader, and there are few. Of the nightly builds only the
 * newest few are: one is made for every change of main and its notes are that change's commit subjects, so a list of all of
 * them would be a log that hides the releases between them. (The project also keeps only the newest few nightlies on GitHub.)
 */
export function pickSkipped(
	all: readonly SkippedRef[],
	running: string | null,
	below: string,
): { picked: SkippedRef[]; more: number; moreNightly: number } {
	let nightlies = 0;
	const between = all
		.filter(
			(r) =>
				(running === null || compareRelease(r.version, running) > 0) &&
				compareRelease(r.version, below) < 0,
		)
		.sort((a, b) => compareRelease(b.version, a.version));
	const listed = between.filter(
		(r) =>
			r.channel !== "nightly" ||
			++nightlies <= NEO_RELEASE.SKIPPED_MAX_NIGHTLIES,
	);
	const picked = listed.slice(0, NEO_RELEASE.SKIPPED_MAX_VERSIONS);
	return {
		picked,
		more: listed.length - picked.length,
		moreNightly: between.length - listed.length,
	};
}

/**
 * Loads the notes of the releases, newest first. `load` answers null for one whose notes cannot be proven and throws when it
 * could not be looked at; `failed` then says that another look may do better. `stop` gives up what is not there yet, and so
 * does the time limit; `load` gets the signal that ends its requests.
 */
export async function loadNotes(
	refs: readonly SkippedRef[],
	load: (ref: SkippedRef, stop: AbortSignal) => Promise<ProvenNotes | null>,
	stop: AbortSignal,
): Promise<{ proven: Map<string, ProvenNotes>; failed: boolean }> {
	const proven = new Map<string, ProvenNotes>();
	let failed = false;
	const late = new AbortController();
	const end = () => late.abort();
	const ended = new Promise<null>((resolve) => {
		late.signal.addEventListener("abort", () => resolve(null), { once: true });
	});
	const timer = setTimeout(end, ALL_WITHIN_MS);
	stop.addEventListener("abort", end, { once: true });
	if (stop.aborted) end();
	let next = 0;
	const worker = async () => {
		while (next < refs.length && !late.signal.aborted) {
			const ref = refs[next++] as SkippedRef;
			const notes = await Promise.race([
				load(ref, late.signal).catch(() => {
					failed = true;
					return null;
				}),
				ended,
			]);
			if (notes) proven.set(ref.version, notes);
		}
	};
	try {
		await Promise.all(Array.from({ length: AT_ONCE }, worker));
	} finally {
		clearTimeout(timer);
		stop.removeEventListener("abort", end);
	}
	return { proven, failed: failed || late.signal.aborted };
}

/** The notes within the size of one release: whole, or up to the last line that fits. */
function cutNotes(notes: string): { notes: string; cut: boolean } {
	const bytes = Buffer.from(notes, "utf8");
	if (bytes.length <= NEO_RELEASE.SKIPPED_NOTE_MAX_BYTES)
		return { notes, cut: false };
	// a character cut in two decodes to U+FFFD
	const head = bytes
		.subarray(0, NEO_RELEASE.SKIPPED_NOTE_MAX_BYTES)
		.toString("utf8")
		.replace(/\uFFFD+$/, "");
	const end = head.lastIndexOf("\n");
	const kept = end > 0 ? head.slice(0, end) : head;
	// a tag the cut went through would show as text
	return {
		notes: kept.replace(/<[A-Za-z/!?][^<>]*$/, "").trimEnd(),
		cut: true,
	};
}

/** The rows of the list, within the size for all of them; `proven` is null while the notes are still loading. */
export function skippedRows(
	picked: readonly SkippedRef[],
	proven: ReadonlyMap<string, ProvenNotes> | null,
): NeoSkippedRelease[] {
	let room = NEO_RELEASE.SKIPPED_NOTES_MAX_BYTES as number;
	return picked.map((ref): NeoSkippedRelease => {
		const known = proven?.get(ref.version);
		const base = { version: ref.version, channel: ref.channel };
		if (!known)
			return {
				...base,
				security: false,
				state: proven === null ? "loading" : "unchecked",
				notes: "",
			};
		const { notes, cut } = cutNotes(known.notes);
		const size = Buffer.byteLength(notes, "utf8");
		const signed = {
			...base,
			published: known.published,
			security: known.security,
		};
		if (size > room) return { ...signed, state: "left-out", notes: "" };
		room -= size;
		return { ...signed, state: cut ? "cut" : "checked", notes };
	});
}
