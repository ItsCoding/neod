/**
 * The Files app's own keys, Ctrl (Cmd on a Mac) + Shift + G ("Go to folder") and + . (hidden files), or nothing. Where
 * the key is looked at is the caller's business: not in a terminal or a text field.
 */
export function filesShortcut(
	event: Pick<
		KeyboardEvent,
		"key" | "code" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey"
	>,
	mac: boolean,
): "goto" | "hidden" | undefined {
	const mod = mac
		? event.metaKey && !event.ctrlKey
		: event.ctrlKey && !event.metaKey;
	if (!mod || !event.shiftKey || event.altKey) return undefined;
	// a Latin letter is what the layout says; anything else is known by the key's place
	const latin = /^[a-z]$/i.test(event.key);
	if (event.key.toLowerCase() === "g" || (!latin && event.code === "KeyG"))
		return "goto";
	// Shift turns "." into another character, which depends on the layout
	if (!latin && event.code === "Period") return "hidden";
	return undefined;
}
