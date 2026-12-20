// The reason a run failed, as the thread draws it after the stream is gone. The server stores it as the part
// `{ type: "error", reason, message, text }` of the failed message: `message` is one fixed sentence per reason, `text` is the cause as
// the run saw it (a model error holds the API's own words) and is never drawn.

type AnyPart = { type: string; [key: string]: unknown };

const GENERIC = "The run failed.";

/** The sentence of a stored error part, or null when the part is not one. */
export function failureNotice(part: AnyPart): string | null {
	if (part.type !== "error") return null;
	// Every reason (also `request-too-large`) has its fixed sentence in `message`; `text` is never drawn.
	const message = part.message;
	return typeof message === "string" && message.trim() !== ""
		? message.trim()
		: GENERIC;
}

/** The failure of the chat's last message, if it holds one. A later message makes it old. */
export function lastFailure(
	messages: readonly { parts: readonly unknown[] }[],
): string | null {
	const last = messages.at(-1);
	if (!last) return null;
	for (const part of last.parts as AnyPart[]) {
		const notice = failureNotice(part);
		if (notice) return notice;
	}
	return null;
}
