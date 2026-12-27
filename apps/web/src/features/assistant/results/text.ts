// Every string of a result is text from outside: a command's output, a file, a web page. It is only ever a text node, and
// characters that draw nothing or turn the writing around are shown as what they are.
import { visible } from "@/features/memory/safe-text";

export { visible };

/** The raw text of a call: as `visible`, but a terminal's codes are shown too, not dropped. */
export const visibleRaw = (text: string): string =>
	visible(text.replaceAll("\u001b", "⟨U+001B⟩"));

/** A value of a call's input as a shown string; "" for anything that is not one. */
export function inputText(input: unknown, key: string): string {
	if (typeof input !== "object" || input === null) return "";
	const value = (input as Record<string, unknown>)[key];
	return typeof value === "string" ? value : "";
}
