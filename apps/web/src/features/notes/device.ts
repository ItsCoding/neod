// How this browser introduces itself to the other devices editing the same note: a short label ("Mac", "PC", "Phone",
// "Browser") and a colour. The label is guessed from the user agent; the owner can replace it (the settings UI is N4.2) and
// the choice is remembered per browser.

const LABEL_KEY = "neo.notes.device-label";
export const MAX_LABEL_LENGTH = 24;

export function guessDeviceLabel(ua: string = navigator.userAgent): string {
	// iPadOS 13+ says "Macintosh" with touch points; a tablet counts as a phone-sized device here.
	if (/iPhone|iPad|iPod|Android/i.test(ua)) return "Phone";
	if (/Macintosh|Mac OS X/i.test(ua)) return "Mac";
	if (/Windows|Linux|X11|CrOS/i.test(ua)) return "PC";
	return "Browser";
}

/** A label the owner typed: trimmed, control characters gone, limited. Empty means "use the guess". */
export function cleanDeviceLabel(raw: string): string {
	return [...raw.replace(/[\p{C}\p{Z}]+/gu, " ").trim()]
		.slice(0, MAX_LABEL_LENGTH)
		.join("");
}

export function getDeviceLabel(): string {
	try {
		const stored = cleanDeviceLabel(localStorage.getItem(LABEL_KEY) ?? "");
		if (stored !== "") return stored;
	} catch {
		// Storage can be unavailable (private mode): fall back to the guess.
	}
	return guessDeviceLabel();
}

/** Remembers the label for this browser; an empty one goes back to the guess. */
export function setDeviceLabel(raw: string): void {
	const label = cleanDeviceLabel(raw);
	try {
		if (label === "") localStorage.removeItem(LABEL_KEY);
		else localStorage.setItem(LABEL_KEY, label);
	} catch {
		// Not remembered; the session still uses it through the caller.
	}
}

/** A readable colour per label, so the same device looks the same on every screen. */
export function deviceColor(label: string): string {
	let hash = 0;
	for (const char of label)
		hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
	return `hsl(${hash % 360} 65% 50%)`;
}
