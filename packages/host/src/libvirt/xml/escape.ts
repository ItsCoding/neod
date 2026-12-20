import { NeoError } from "@neo/shared";

// XML 1.0 `Char`: tab, newline, carriage return, and everything from U+0020 except the surrogates and U+FFFE/U+FFFF.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are exactly what is refused
const INVALID_XML_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/;
const LONE_SURROGATE =
	/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const ENTITIES: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&apos;",
};

/**
 * Text for an XML element or attribute value: the five predefined entities are escaped. A character that is not
 * valid in XML 1.0 cannot be represented at all, so it is refused (INVALID) instead of being dropped.
 */
export function escapeXml(text: string): string {
	if (INVALID_XML_CHAR.test(text) || LONE_SURROGATE.test(text)) {
		throw new NeoError(
			"INVALID",
			"The text contains a character that cannot be stored",
		);
	}
	return text.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);
}
