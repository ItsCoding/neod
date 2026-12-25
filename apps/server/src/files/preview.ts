// The parts of `GET /api/files/preview` that need no request and no service (routes.ts, docs/files-browser.md). A file of a
// Docker volume is shown by the same rules (docker/volume-route.ts).
import { pipeline, type Readable, Transform } from "node:stream";
import {
	FILE_PREVIEW_TYPES,
	type FilePreviewKind,
	fileExtension,
	type PreviewType,
} from "@neo/shared";
import type { ByteRange } from "./protocol.js";

/** The kinds the route serves (Markdown is read as text instead). */
type ServedKind = Exclude<FilePreviewKind, "markdown">;

/** What a file of this name is shown as: from its extension, never from the file. Undefined: it is not shown. */
export function previewTypeOf(name: string): PreviewType | undefined {
	const extension = fileExtension(name);
	return extension !== null && Object.hasOwn(FILE_PREVIEW_TYPES, extension)
		? FILE_PREVIEW_TYPES[extension]
		: undefined;
}

/**
 * Stricter than the gate, which lets a same-site page through: only neo's own page shows a preview. A browser that sends no
 * `Sec-Fetch-Site` is let through; the gate still applies.
 */
export function previewSiteAllowed(
	site: string | string[] | undefined,
): boolean {
	return site === undefined || site === "same-origin";
}

/** The headers of a file shown by the page, the same wherever it comes from. `disposition` is an `inline` one. */
export function previewHeaders(
	type: PreviewType,
	disposition: string,
): Record<string, string> {
	return {
		"content-type": type.contentType,
		"content-disposition": disposition,
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
		"cross-origin-resource-policy": "same-origin",
		"content-security-policy": previewPolicy(type.kind),
	};
}

/**
 * The one range of a `Range` header in the `bytes=` unit, or null for anything else (several ranges, another unit, an end
 * before the start), which means the header is ignored (RFC 9110). At most 15 digits, so every number is exact.
 */
export function parseRange(header: string | undefined): ByteRange | null {
	const match = header?.match(/^bytes=(\d{0,15})-(\d{0,15})$/);
	if (!match) return null;
	const [, first = "", last = ""] = match;
	if (first === "") return last === "" ? null : { last: Number(last) };
	const start = Number(first);
	const end = last === "" ? null : Number(last);
	return end !== null && end < start ? null : { start, end };
}

const DESTINATIONS: Record<ServedKind, readonly string[]> = {
	image: ["image"],
	video: ["video"],
	audio: ["audio"],
	// `empty`: the follow-up requests of a browser's PDF viewer
	pdf: ["document", "empty"],
};

/** Whether `Sec-Fetch-Dest` fits the kind of file. A browser that sends none is let through; the gate still applies. */
export function fetchDestAllowed(
	kind: ServedKind,
	dest: string | undefined,
): boolean {
	return dest === undefined || DESTINATIONS[kind].includes(dest);
}

/**
 * The Content-Security-Policy of a preview: nothing may load or run. A browser's PDF viewer does not work in a sandbox,
 * so a PDF only may not be framed.
 */
export function previewPolicy(kind: ServedKind): string {
	return kind === "pdf"
		? "default-src 'none'; frame-ancestors 'none'"
		: "default-src 'none'; sandbox";
}

/** Whether a request is an opening of the file (audited): from byte 0, and more than Safari's `bytes=0-1` probe. */
export function countsAsOpening(range: ByteRange | null): boolean {
	if (range === null) return true;
	return (
		"start" in range &&
		range.start === 0 &&
		(range.end === null || range.end >= 2)
	);
}

export interface PreviewSlot {
	/** The stream has started, and this is how to end it. Until then the slot cannot be taken away. */
	setStop(stop: () => void): void;
	/** Gives the slot back; it may be called any number of times. */
	release(): void;
}

interface Held {
	session: string;
	stop?: () => void;
}

/**
 * The preview streams, apart from the transfer slots of uploads and downloads: so many per session, and so many of all
 * sessions together, because every stream holds a helper and a helper socket takes only 32 connections. A browser keeps
 * media requests open for as long as it likes, so a full pool ends its oldest stream. A stream that is still starting has
 * its helper already and nothing to end yet: it counts, and when only such are in the way the new one is refused.
 */
export class PreviewSlots {
	readonly #perSession: number;
	readonly #total: number;
	/** Oldest first. */
	readonly #held: Held[] = [];

	constructor(perSession: number, total = Number.POSITIVE_INFINITY) {
		this.#perSession = perSession;
		this.#total = total;
	}

	/** A place for one more stream of this session, or null when none can be made. */
	take(session: string): PreviewSlot | null {
		const own = this.#held.filter((held) => held.session === session);
		// Ending one of the session's own makes room in the whole pool too.
		const full =
			own.length >= this.#perSession
				? own
				: this.#held.length >= this.#total
					? this.#held
					: null;
		if (full) {
			const oldest = full.find((held) => held.stop !== undefined);
			if (!oldest) return null;
			this.#remove(oldest);
			oldest.stop?.();
		}
		const slot: Held = { session };
		this.#held.push(slot);
		return {
			setStop: (stop) => {
				slot.stop = stop;
			},
			release: () => this.#remove(slot),
		};
	}

	active(session: string): number {
		return this.#held.filter((held) => held.session === session).length;
	}

	#remove(slot: Held): void {
		const at = this.#held.indexOf(slot);
		if (at !== -1) this.#held.splice(at, 1);
	}
}

/**
 * `body`, and `cut` is called when nothing has passed through it for `ms`: a player that is paused stops reading, and
 * its helper would otherwise wait with it for hours. The player asks again, with a range, when it goes on.
 */
export function cutWhenIdle(
	body: Readable,
	ms: number,
	cut: () => void,
): Readable {
	const timer = setTimeout(cut, ms);
	timer.unref();
	const through = new Transform({
		transform(chunk, _encoding, callback) {
			timer.refresh();
			callback(null, chunk);
		},
	});
	through.once("close", () => clearTimeout(timer));
	pipeline(body, through, () => clearTimeout(timer));
	return through;
}
