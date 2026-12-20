import type { Keymap } from "@neo/shared";

/** X11 keysyms the console sends (the RFB protocol speaks keysyms). */
export const KEYSYM = {
	BackSpace: 0xff08,
	Tab: 0xff09,
	Return: 0xff0d,
	Escape: 0xff1b,
	Home: 0xff50,
	Left: 0xff51,
	Up: 0xff52,
	Right: 0xff53,
	Down: 0xff54,
	PageUp: 0xff55,
	PageDown: 0xff56,
	End: 0xff57,
	Insert: 0xff63,
	Delete: 0xffff,
	ControlL: 0xffe3,
	ShiftL: 0xffe1,
	AltL: 0xffe9,
	SuperL: 0xffeb,
	F1: 0xffbe,
} as const;

/** One key to send: a keysym, the DOM `code` noVNC uses to track key state (null: let QEMU map the keysym), up/down. */
export interface KeySpec {
	keysym: number;
	code: string | null;
	/** Omitted: press and release. */
	down?: boolean;
}

/** The helper keys of the toolbar and the phone key bar. */
export const HELPER_KEYS = {
	Esc: { keysym: KEYSYM.Escape, code: "Escape" },
	Tab: { keysym: KEYSYM.Tab, code: "Tab" },
	Ctrl: { keysym: KEYSYM.ControlL, code: "ControlLeft" },
	Alt: { keysym: KEYSYM.AltL, code: "AltLeft" },
	Win: { keysym: KEYSYM.SuperL, code: "MetaLeft" },
	Up: { keysym: KEYSYM.Up, code: "ArrowUp" },
	Down: { keysym: KEYSYM.Down, code: "ArrowDown" },
	Left: { keysym: KEYSYM.Left, code: "ArrowLeft" },
	Right: { keysym: KEYSYM.Right, code: "ArrowRight" },
	Home: { keysym: KEYSYM.Home, code: "Home" },
	End: { keysym: KEYSYM.End, code: "End" },
	PageUp: { keysym: KEYSYM.PageUp, code: "PageUp" },
	PageDown: { keysym: KEYSYM.PageDown, code: "PageDown" },
	Delete: { keysym: KEYSYM.Delete, code: "Delete" },
} as const satisfies Record<string, KeySpec>;

export type HelperKey = keyof typeof HELPER_KEYS;

/** F1 to F12. */
export const functionKey = (n: number): KeySpec => ({
	keysym: KEYSYM.F1 + n - 1,
	code: `F${n}`,
});

/**
 * Characters beyond printable ASCII that a layout can type. Latin-1 characters have a keysym equal to their code point;
 * the euro sign has its own (0x20ac). The guest's own layout decides what the keysym turns into, which is why the
 * paste dialog asks for the layout of the machine.
 */
const EXTRA: Record<Keymap, string> = {
	"en-us": "",
	"en-gb": "£",
	de: "äöüÄÖÜß€§°´",
	"de-ch": "äöüÄÖÜéèàç§°£",
	fr: "éèàçùâêîôûëïüÉÈÀÇ€£°§µ",
	es: "ñÑáéíóúü¿¡ÁÉÍÓÚÜ€ªº",
	it: "àèéìòù£°§",
};

export interface TextKeys {
	keysyms: number[];
	/** Characters that cannot be typed with this layout, each once, in order of appearance. They are not sent. */
	unsupported: string[];
}

const keysymOf = (char: string): number | null => {
	const code = char.codePointAt(0);
	if (code === undefined) return null;
	if (code === 0x20ac) return 0x20ac;
	if (code >= 0x20 && code <= 0x7e) return code;
	if (code >= 0xa0 && code <= 0xff) return code;
	return null;
};

/**
 * Turns text into keysyms to type. Printable ASCII for every layout, the extra characters of the layout (German
 * umlauts and the sharp s for `de`, ...), newline as Return and tab as Tab. A character the layout cannot type is
 * reported in `unsupported`, never dropped silently and never sent as a wrong key.
 */
export function textToKeys(text: string, layout: Keymap): TextKeys {
	const keysyms: number[] = [];
	const unsupported: string[] = [];
	const extra = EXTRA[layout];
	const note = (char: string) => {
		if (!unsupported.includes(char)) unsupported.push(char);
	};
	for (const char of text.replaceAll("\r\n", "\n").replaceAll("\r", "\n")) {
		if (char === "\n") keysyms.push(KEYSYM.Return);
		else if (char === "\t") keysyms.push(KEYSYM.Tab);
		else {
			const sym = keysymOf(char);
			const ascii = char >= " " && char <= "~";
			if (sym !== null && (ascii || extra.includes(char))) keysyms.push(sym);
			else note(char);
		}
	}
	return { keysyms, unsupported };
}

/** `textToKeysyms(text, layout)` as in the card: the keysyms to send (unsupported characters are left out of it). */
export function textToKeysyms(text: string, layout: Keymap): number[] {
	return textToKeys(text, layout).keysyms;
}
