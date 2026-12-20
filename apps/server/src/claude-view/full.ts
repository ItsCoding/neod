import {
	CLAUDE_FULL_FIELDS,
	type ClaudeFullField,
	NeoError,
} from "@neo/shared";
import { sizeOf } from "./model.js";
import { type ParseCaps, parseLine } from "./parse.js";
import { type PatchHunk, persistedPath, type SavedPath } from "./project.js";
import { MESSAGE_BYTES } from "./wire.js";

// On-demand reads: the view holds a cut copy of a long text, an output, a patch, an input; the whole of it is read again from the
// transcript line the item came from (named by its byte offset, `src`) with generous caps and cut to fit one message. Pure
// functions over one line of text; the follower checks the line, the session and the file (follower.ts).

export { CLAUDE_FULL_FIELDS as FULL_FIELDS, type ClaudeFullField as FullField };

/** The most UTF-8 bytes of text one answer carries. The rest of a longer text is read in the terminal. */
export const FULL_TEXT_BYTES = 448 * 1024;

/** What a parse of one line for one item keeps: a single item may be big, so the caps are 100 times those of the view. */
export const FULL_CAPS: ParseCaps = {
	text: 2_000_000,
	result: 2_000_000,
	input: 2_000_000,
	patchLines: 20_000,
	patchLineChars: 20_000,
};

export type FullAnswer =
	/** `bytes`: the UTF-8 size of the whole field before the cut. */
	| { kind: "text"; text: string; cut: boolean; bytes: number }
	| { kind: "patch"; hunks: PatchHunk[]; cut: boolean };

/** `text` cut to at most `maxBytes` of UTF-8, never inside a character (a surrogate pair is one character). */
export function cutUtf8(
	text: string,
	maxBytes: number,
): { text: string; cut: boolean } {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, cut: false };
	const bytes = Buffer.from(text, "utf8");
	let end = Math.max(0, maxBytes);
	// the first byte left out is a continuation byte: the character it belongs to would be torn
	while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
	return { text: bytes.subarray(0, end).toString("utf8"), cut: true };
}

/** The marker `cap` puts at the end of a text it cut. */
const CUT_MARKER = /\n\[\.\.\. \d+ more characters\]$/;

const isRec = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

const text = (value: string, parserCut: boolean): FullAnswer => ({
	kind: "text",
	text: value,
	cut: parserCut,
	bytes: Buffer.byteLength(value, "utf8"),
});

/**
 * The whole field of the item `itemId` in one transcript line, or null when the line holds no such item or the field does not
 * apply to it. `itemId` is the id of the thread item: of a message, or of the tool call a result belongs to.
 */
export function extractFull(
	line: string,
	itemId: string,
	field: ClaudeFullField,
): FullAnswer | null {
	const { events } = parseLine(line, "main", FULL_CAPS);
	switch (field) {
		case "text": {
			for (const event of events) {
				if (event.id !== itemId) continue;
				if (
					event.kind === "user-message" ||
					event.kind === "assistant-text" ||
					event.kind === "assistant-thinking" ||
					event.kind === "local-command-output"
				)
					return text(event.text, event.cut === true);
			}
			return null;
		}
		case "result":
		case "stdout":
		case "stderr":
		case "patch": {
			for (const event of events) {
				if (event.kind !== "tool-result" || event.toolCallId !== itemId)
					continue;
				if (field === "result")
					return text(event.text, CUT_MARKER.test(event.text));
				if (field === "patch") {
					const hunks = event.view?.structuredPatch;
					return hunks
						? {
								kind: "patch",
								hunks,
								cut: event.view?.patchTruncated === true,
							}
						: null;
				}
				const value = event.view?.[field];
				return value === undefined ? null : text(value, CUT_MARKER.test(value));
			}
			return null;
		}
		case "input":
		case "content": {
			for (const event of events) {
				if (event.kind !== "tool-call" || event.id !== itemId) continue;
				if (event.input === null || event.input === undefined) return null;
				if (field === "input") {
					const json = JSON.stringify(event.input, null, 2);
					return text(json, false);
				}
				const content = isRec(event.input) ? event.input.content : undefined;
				return event.name === "Write" && typeof content === "string"
					? text(content, CUT_MARKER.test(content))
					: null;
			}
			return null;
		}
		default:
			return null;
	}
}

/** Where Claude Code saved the output of the tool call `itemId`, as its result text says (folder and session are the caller's to check). */
export function extractSaved(line: string, itemId: string): SavedPath | null {
	const { events } = parseLine(line, "main", FULL_CAPS);
	for (const event of events)
		if (event.kind === "tool-result" && event.toolCallId === itemId)
			return persistedPath(event.text) ?? null;
	return null;
}

/** Room in an answer's message for what is not the text: the framing of the tRPC response. */
const ANSWER_ENVELOPE_BYTES = 4096;

/**
 * The answer cut so that it, as JSON, is at most one message: the text goes to `FULL_TEXT_BYTES` of UTF-8 first, then shrinks
 * while JSON escaping (quotes, newlines, control characters) makes it bigger than that; a patch loses its last lines.
 */
export function fitAnswer(answer: FullAnswer): FullAnswer {
	const limit = MESSAGE_BYTES - ANSWER_ENVELOPE_BYTES;
	if (answer.kind === "text") {
		let max = FULL_TEXT_BYTES;
		let out = cutUtf8(answer.text, max);
		let fitted: FullAnswer = {
			...answer,
			text: out.text,
			cut: answer.cut || out.cut,
		};
		while (sizeOf(fitted) > limit && max > 1_024) {
			max = Math.floor(max * 0.8);
			out = cutUtf8(answer.text, max);
			fitted = { ...answer, text: out.text, cut: true };
		}
		return fitted;
	}
	let hunks = answer.hunks;
	let cut = answer.cut;
	while (sizeOf({ kind: "patch", hunks, cut }) > limit && hunks.length > 0) {
		const last = hunks[hunks.length - 1] as PatchHunk;
		cut = true;
		const kept = last.lines.slice(0, Math.floor(last.lines.length / 2));
		hunks =
			kept.length > 0
				? [...hunks.slice(0, -1), { ...last, lines: kept }]
				: hunks.slice(0, -1);
	}
	return { kind: "patch", hunks, cut };
}

// ---- images ------------------------------------------------------------------------------------------------------------------

/** Characters of base64 in one part of an image: with the framing it stays under one message. */
export const IMAGE_PART_CHARS = 384 * 1024;
/** Only these are ever shown: an svg can hold script, and nothing else is a picture the browser decodes safely. */
export const IMAGE_TYPES = [
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
] as const;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

export interface ImagePart {
	mediaType: (typeof IMAGE_TYPES)[number];
	part: number;
	parts: number;
	/** A slice of the base64 text; the parts joined are the whole image. */
	data: string;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The image blocks inside a list of content blocks. */
const imagesOf = (content: unknown): Record<string, unknown>[] =>
	Array.isArray(content)
		? content.filter(
				(b): b is Record<string, unknown> => isRec(b) && b.type === "image",
			)
		: [];

/**
 * One part of the `index`-th image of an item in one transcript line: for a tool call id, an image block inside the content of
 * that call's `tool_result`; for a user message (its record id), an image block of the message's content. Null for no such image,
 * an image type that is not allowed, broken base64 or an image over the limit. A part past the end is `INVALID`.
 */
export function extractImage(
	line: string,
	itemId: string,
	index: number,
	part: number,
): ImagePart | null {
	let rec: unknown;
	try {
		rec = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRec(rec) || !isRec(rec.message)) return null;
	const content = rec.message.content;
	let blocks: Record<string, unknown>[] = [];
	if (typeof rec.uuid === "string" && itemId.split("~")[0] === rec.uuid)
		blocks = imagesOf(content);
	if (blocks.length === 0 && Array.isArray(content)) {
		for (const block of content) {
			if (
				isRec(block) &&
				block.type === "tool_result" &&
				block.tool_use_id === itemId
			) {
				blocks = imagesOf(block.content);
				break;
			}
		}
	}
	const image = blocks[index];
	if (!image || !isRec(image.source) || image.source.type !== "base64")
		return null;
	const mediaType = image.source.media_type;
	const data = image.source.data;
	if (
		typeof mediaType !== "string" ||
		!(IMAGE_TYPES as readonly string[]).includes(mediaType) ||
		typeof data !== "string" ||
		data.length === 0 ||
		!BASE64.test(data)
	)
		return null;
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	if (Math.floor((data.length * 3) / 4) - padding > IMAGE_MAX_BYTES)
		return null;
	const parts = Math.ceil(data.length / IMAGE_PART_CHARS);
	if (part >= parts) throw new NeoError("INVALID", "That part does not exist");
	return {
		mediaType: mediaType as ImagePart["mediaType"],
		part,
		parts,
		data: data.slice(part * IMAGE_PART_CHARS, (part + 1) * IMAGE_PART_CHARS),
	};
}
