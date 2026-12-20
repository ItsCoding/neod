// What a refused or failed send says to the owner. The AI SDK's transport throws an error whose message is the response body,
// verbatim, so a refusal of the send route (`{ "error": { "code", "message" } }`) arrives as raw JSON. The owner reads a sentence
// of our own for each code instead. The server's own words are used only where they carry a fact the page cannot know (the reason
// of an invalid body, of a conflict), and only as plain text.

export const TOO_MANY_SCREENSHOTS =
	"This chat has too many screenshots or files to continue. Start a new chat.";
const GENERIC = "The message was not sent.";
const LOST = "The connection was lost. The message was not sent.";

const WORDS: Record<string, string> = {
	no_key: "No Anthropic API key is set. Add one in the Assistant settings.",
	slot_busy: "Another chat is running. Open it or stop it first.",
	chat_busy: "This chat is already answering.",
	run_stopping: "A run is still stopping. Try again in a moment.",
	bad_attachment:
		"A file is no longer waiting for this message. Remove it and attach it again.",
	unauthorized: "Your session ended. Sign in again, then send the message.",
	csrf: "The page's security token is out of date. Reload the page and try again.",
	forbidden: "The server refused this request.",
	not_enabled: "The Assistant is not turned on.",
	not_found: "That chat or message no longer exists.",
	could_not_start: "The Assistant could not start a run. Try again.",
	"request-too-large": TOO_MANY_SCREENSHOTS,
};

const PLAIN_WORDS: Record<string, string> = {
	Forbidden: "The server refused this request.",
	"Misdirected request":
		"The server does not accept this address. Open neod at its usual address.",
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
	typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: null;

/** A server sentence that is safe to show as it is: short, one line, no markup or JSON. */
const plain = (text: unknown): string | null =>
	typeof text === "string" &&
	text.trim() !== "" &&
	text.length <= 240 &&
	!/[<>{}\n]/.test(text)
		? text.trim()
		: null;

function parse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** The owner's sentence for the error a send ended with. Never raw JSON. */
export function describeSendError(error: unknown): string {
	const err = asRecord(error);
	const body =
		typeof err?.responseBody === "string"
			? err.responseBody
			: typeof err?.message === "string"
				? err.message
				: "";
	const answer = asRecord(parse(body));
	if (answer) {
		const refusal = answer.error;
		const detail = asRecord(refusal);
		if (detail && typeof detail.code === "string") {
			const code = detail.code;
			const reason = plain(detail.message);
			if (code === "invalid") {
				return reason
					? `The Assistant did not accept the message: ${reason}`
					: "The Assistant did not accept the message.";
			}
			if (code === "conflict") {
				return reason
					? `The chat cannot take a message now: ${reason}`
					: "The chat cannot take a message now.";
			}
			return WORDS[code] ?? GENERIC;
		}
		const known =
			typeof refusal === "string" ? PLAIN_WORDS[refusal] : undefined;
		if (known) return known;
		const reason = plain(refusal);
		return reason ? `${GENERIC} ${reason}` : GENERIC;
	}
	// Not JSON: a lost connection, a proxy's page, or a sentence of the stream's own (an error chunk of the run).
	const message = typeof err?.message === "string" ? err.message : "";
	if (
		error instanceof TypeError ||
		/failed to fetch|network|load failed/i.test(message)
	) {
		return LOST;
	}
	const status = typeof err?.statusCode === "number" ? err.statusCode : null;
	if (status !== null) {
		return `The server did not accept the message (${status}). ${GENERIC}`;
	}
	return plain(message) ?? GENERIC;
}
