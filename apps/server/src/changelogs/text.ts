// Text from outside (a VM, a registry, GitHub) is data, never instructions. Before it is stored or sent anywhere it loses its
// control characters and is cut to a byte cap.

// Control characters except tab and newline; the escape character of terminal sequences goes with them.
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is the very filter for them
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
// Colour and cursor sequences, so that what is left of one does not read as text.
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is the very filter for them
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export const byteLength = (text: string): number => Buffer.byteLength(text);

/** Removes carriage returns, terminal sequences and control characters. */
export function clean(text: string): string {
	return text.replace(/\r\n?/g, "\n").replace(ANSI, "").replace(CONTROL, "");
}

/** The longest start of `text` that fits in `max` bytes and does not end in half a character. */
export function capBytes(
	text: string,
	max: number,
): { text: string; cut: boolean } {
	if (byteLength(text) <= max) return { text, cut: false };
	const kept = Buffer.from(text).subarray(0, Math.max(0, max)).toString("utf8");
	return { text: kept.replace(/�+$/, ""), cut: true };
}
