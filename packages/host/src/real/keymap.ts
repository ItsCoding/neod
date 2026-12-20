import { type Keymap, NeoError } from "@neo/shared";

/**
 * How text and key names become RFB keysyms (spec 6). QEMU's VNC server maps a keysym to a scancode with the machine's
 * `keymap` (the `keymap` attribute of its `<graphics>`), so the keysym of a character is the same on every layout (the
 * X11 keysym of a Latin-1 character is its code point; the euro sign is 0x20ac). What changes between layouts is the
 * modifier a key needs. QEMU never adds one (it even folds `A` to `a` before the lookup), so the client holds Shift and
 * AltGr itself, like a real keyboard, and that is what this table says.
 *
 * Supported layouts: `en-us`, `en-gb` (the same modifiers for ASCII, plus the pound and euro signs) and `de`. Another
 * keymap of the `Keymap` list (de-ch, fr, es, it) is refused by name: its table was never checked against a real guest.
 * A machine with no `keymap` attribute is typed as `en-us` (QEMU's own default; the caller decides that). A keymap that
 * is not on the list at all arrives here as `null`: text and single-character keys are refused, named keys stay.
 */

/** One key press: the keysym, with the modifiers that have to be held while it is down. */
export interface Stroke {
	keysym: number;
	shift?: boolean;
	altgr?: boolean;
}

/** The keysyms of the modifier keys and of the named keys (X11 `keysymdef.h`). */
export const KEYSYM = {
	BackSpace: 0xff08,
	Tab: 0xff09,
	Return: 0xff0d,
	Escape: 0xff1b,
	Delete: 0xffff,
	Home: 0xff50,
	Left: 0xff51,
	Up: 0xff52,
	Right: 0xff53,
	Down: 0xff54,
	Page_Up: 0xff55,
	Page_Down: 0xff56,
	End: 0xff57,
	Insert: 0xff63,
	Print: 0xff61,
	Menu: 0xff67,
	Num_Lock: 0xff7f,
	Caps_Lock: 0xffe5,
	Scroll_Lock: 0xff14,
	space: 0x20,
	Shift_L: 0xffe1,
	Control_L: 0xffe3,
	Alt_L: 0xffe9,
	Super_L: 0xffeb,
	/** AltGr (ISO_Level3_Shift). */
	AltGr: 0xfe03,
} as const;

const EURO = 0x20ac;

const code = (char: string): number =>
	char === "€" ? EURO : (char.codePointAt(0) ?? 0);

/** ASCII that needs Shift on a US keyboard (letters are handled by case). */
const US_SHIFTED = new Set('~!@#$%^&*()_+{}|:"<>?');

/** German layout: characters typed with Shift, with AltGr, and the dead keys (they only show after a following space). */
const DE_SHIFT = new Set("!\"$%&/()=?*'_:;>§°ÜÖÄ`");
const DE_ALTGR = new Set("@€[]{}\\~|²³µ");
const DE_PLAIN = new Set("0123456789#+,-.<ßüöä ");
const DE_DEAD = new Set("^`´");

const isAsciiLetter = (char: string): boolean => /^[A-Za-z]$/.test(char);

/** The key press that types `char` on `keymap`, and whether the layout makes it a dead key (a space has to follow). */
function strokeFor(
	char: string,
	keymap: Keymap,
): { stroke: Stroke; dead: boolean } | null {
	const keysym = code(char);
	if (keymap === "en-us" || keymap === "en-gb") {
		if (char === "€" && keymap === "en-gb")
			return { stroke: { keysym, altgr: true }, dead: false };
		if (char === "£" && keymap === "en-gb")
			return { stroke: { keysym, shift: true }, dead: false };
		if (keysym < 0x20 || keysym > 0x7e) return null;
		const shift =
			(isAsciiLetter(char) && char !== char.toLowerCase()) ||
			US_SHIFTED.has(char);
		return {
			stroke: shift ? { keysym, shift: true } : { keysym },
			dead: false,
		};
	}
	if (keymap === "de") {
		if (isAsciiLetter(char))
			return {
				stroke:
					char === char.toLowerCase() ? { keysym } : { keysym, shift: true },
				dead: false,
			};
		const dead = DE_DEAD.has(char);
		// ´ is the key left of Backspace and needs no Shift; ^ the key left of 1; ` is Shift on ´.
		if (DE_PLAIN.has(char) || char === "^" || char === "´")
			return { stroke: { keysym }, dead };
		if (DE_SHIFT.has(char)) return { stroke: { keysym, shift: true }, dead };
		if (DE_ALTGR.has(char)) return { stroke: { keysym, altgr: true }, dead };
		return null;
	}
	return null;
}

/** The layouts `textToStrokes` and `keyStrokes` know. */
export const TYPING_KEYMAPS: readonly Keymap[] = ["en-us", "en-gb", "de"];

/** `null` is a machine whose keymap neo does not recognise: nothing can be typed on it, because the modifiers are unknown. */
function assertTypable(keymap: Keymap | null): asserts keymap is Keymap {
	if (keymap === null)
		throw new NeoError(
			"INVALID",
			"Text cannot be typed: the machine's keymap is not one neod knows. Set the machine's keymap in Hardware first (named keys and commands in the guest still work)",
		);
	if (!TYPING_KEYMAPS.includes(keymap))
		throw new NeoError(
			"INVALID",
			`Typing is not supported for the ${keymap} keymap (supported: ${TYPING_KEYMAPS.join(", ")}); use key presses or a command in the guest`,
		);
}

function unsupported(char: string, keymap: Keymap): NeoError {
	const point = (char.codePointAt(0) ?? 0)
		.toString(16)
		.toUpperCase()
		.padStart(4, "0");
	return new NeoError(
		"INVALID",
		`The character "${char}" (U+${point}) cannot be typed with the ${keymap} keymap`,
	);
}

/**
 * The key presses that type `text`, in order. A newline is Return (a `\r\n` pair is one Return), a tab is Tab. A dead key
 * (`^`, `` ` `` and `´` on `de`) is followed by a space press, which makes the guest print the character itself. A
 * character the layout cannot produce is an INVALID error that names it.
 */
export function textToStrokes(text: string, keymap: Keymap | null): Stroke[] {
	assertTypable(keymap);
	const out: Stroke[] = [];
	const chars = [...text];
	for (let i = 0; i < chars.length; i++) {
		const char = chars[i] as string;
		if (char === "\r") {
			if (chars[i + 1] === "\n") continue;
			out.push({ keysym: KEYSYM.Return });
			continue;
		}
		if (char === "\n") {
			out.push({ keysym: KEYSYM.Return });
			continue;
		}
		if (char === "\t") {
			out.push({ keysym: KEYSYM.Tab });
			continue;
		}
		const found = strokeFor(char, keymap);
		if (!found) throw unsupported(char, keymap);
		out.push(found.stroke);
		if (found.dead) out.push({ keysym: KEYSYM.space });
	}
	return out;
}

const MODIFIERS: Record<string, number> = {
	ctrl: KEYSYM.Control_L,
	control: KEYSYM.Control_L,
	shift: KEYSYM.Shift_L,
	alt: KEYSYM.Alt_L,
	altgr: KEYSYM.AltGr,
	iso_level3_shift: KEYSYM.AltGr,
	super: KEYSYM.Super_L,
	meta: KEYSYM.Super_L,
	win: KEYSYM.Super_L,
	windows: KEYSYM.Super_L,
	cmd: KEYSYM.Super_L,
};

const NAMED: Record<string, number> = {
	return: KEYSYM.Return,
	enter: KEYSYM.Return,
	kp_enter: KEYSYM.Return,
	tab: KEYSYM.Tab,
	escape: KEYSYM.Escape,
	esc: KEYSYM.Escape,
	backspace: KEYSYM.BackSpace,
	delete: KEYSYM.Delete,
	del: KEYSYM.Delete,
	home: KEYSYM.Home,
	end: KEYSYM.End,
	left: KEYSYM.Left,
	up: KEYSYM.Up,
	right: KEYSYM.Right,
	down: KEYSYM.Down,
	page_up: KEYSYM.Page_Up,
	prior: KEYSYM.Page_Up,
	pageup: KEYSYM.Page_Up,
	page_down: KEYSYM.Page_Down,
	next: KEYSYM.Page_Down,
	pagedown: KEYSYM.Page_Down,
	insert: KEYSYM.Insert,
	print: KEYSYM.Print,
	menu: KEYSYM.Menu,
	num_lock: KEYSYM.Num_Lock,
	caps_lock: KEYSYM.Caps_Lock,
	scroll_lock: KEYSYM.Scroll_Lock,
	space: KEYSYM.space,
	plus: 0x2b,
	minus: 0x2d,
};

/** One key name ("Return", "F5", "a", "@") as a key press. */
function singleKey(name: string, keymap: Keymap | null): Stroke {
	const lower = name.toLowerCase();
	const named = NAMED[lower];
	if (named !== undefined) return { keysym: named };
	const fn = /^f([1-9]|1[0-2])$/.exec(lower);
	if (fn?.[1]) return { keysym: 0xffbd + Number(fn[1]) };
	if ([...name].length === 1) {
		assertTypable(keymap);
		const found = strokeFor(name, keymap);
		if (!found) throw unsupported(name, keymap);
		return found.stroke;
	}
	throw new NeoError(
		"INVALID",
		`Unknown key "${name}" (use a name like Return, Tab, Escape, F5, Page_Down, or a single character)`,
	);
}

/** Splits "ctrl+alt+Delete" at the plus signs; a final plus ("ctrl++") or a lone "+" is the key itself. */
function splitCombo(text: string): string[] {
	if (text === "+") return ["+"];
	if (text.endsWith("++")) return [...text.slice(0, -2).split("+"), "+"];
	return text.split("+");
}

/**
 * The keys of one `key` event, in the order they go down: modifiers first (the ones named, then those the last key
 * needs on this layout), then the key. A combination like "ctrl+shift+t" is a list; the caller presses them in order and
 * releases them in reverse.
 */
export function keyToKeysyms(text: string, keymap: Keymap | null): number[] {
	const parts = splitCombo(text.trim());
	if (parts.some((part) => part === ""))
		throw new NeoError("INVALID", `Not a key: "${text}"`);
	const last = parts[parts.length - 1] as string;
	const out: number[] = [];
	for (const part of parts.slice(0, -1)) {
		const modifier = MODIFIERS[part.toLowerCase()];
		if (modifier === undefined)
			throw new NeoError(
				"INVALID",
				`"${part}" is not a modifier (ctrl, shift, alt, altgr, super) in "${text}"`,
			);
		if (!out.includes(modifier)) out.push(modifier);
	}
	const lone = MODIFIERS[last.toLowerCase()];
	if (lone !== undefined && !out.includes(lone)) {
		out.push(lone);
		return out;
	}
	const stroke = singleKey(last, keymap);
	if (stroke.shift && !out.includes(KEYSYM.Shift_L)) out.push(KEYSYM.Shift_L);
	if (stroke.altgr && !out.includes(KEYSYM.AltGr)) out.push(KEYSYM.AltGr);
	out.push(stroke.keysym);
	return out;
}
