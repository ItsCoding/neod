export type Modifiers = { ctrl: boolean; alt: boolean };

export const NO_MODIFIERS: Modifiers = { ctrl: false, alt: false };

const ARROWS = { up: "A", down: "B", right: "C", left: "D" } as const;
type ArrowKey = keyof typeof ARROWS;

const TEXT = {
	esc: "\x1b",
	tab: "\t",
	pipe: "|",
	tilde: "~",
	slash: "/",
	dash: "-",
	underscore: "_",
	ctrlc: "\x03",
} as const;
export type BarKey = ArrowKey | keyof typeof TEXT;

const isArrow = (key: BarKey): key is ArrowKey => key in ARROWS;

/** Ctrl + a letter (or `@ [ \ ] ^ _`) is its control code. Anything else is unchanged. */
function controlOf(text: string) {
	const code = text.toUpperCase().charCodeAt(0);
	return text.length === 1 && code >= 64 && code <= 95
		? String.fromCharCode(code - 64)
		: text;
}

/** One typed character with the armed modifiers: Ctrl makes a control code, Alt prefixes ESC. */
export function withModifiers(text: string, mods: Modifiers): string {
	const ctrled = mods.ctrl ? controlOf(text) : text;
	return mods.alt ? `\x1b${ctrled}` : ctrled;
}

/**
 * The bytes a key of the bar sends. Ctrl makes a control code, Alt prefixes ESC, and arrows carry the xterm modifier
 * (`ESC [ 1 ; 5 D` is Ctrl+Left) when a modifier is held.
 */
export function keyBytes(key: BarKey, mods: Modifiers = NO_MODIFIERS): string {
	if (isArrow(key)) {
		const letter = ARROWS[key];
		const param = 1 + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0);
		return param === 1 ? `\x1b[${letter}` : `\x1b[1;${param}${letter}`;
	}
	return withModifiers(TEXT[key], mods);
}

/**
 * Keys a phone has no keyboard for. Ctrl and Alt are sticky: they apply to the next key only, of the bar or of the
 * soft keyboard, so the owner of `mods` (the workspace) also reads and clears them for typed characters. The bar does
 * not take focus (mouse-down is cancelled), so the soft keyboard stays up.
 */
export function PhoneKeyBar({
	onSend,
	mods,
	onMods,
	disabled,
}: {
	onSend: (data: string) => void;
	mods: Modifiers;
	onMods: (mods: Modifiers) => void;
	disabled?: boolean;
}) {
	const press = (key: BarKey) => {
		onSend(keyBytes(key, mods));
		onMods(NO_MODIFIERS);
	};
	const toggle = (name: keyof Modifiers) =>
		onMods({ ...mods, [name]: !mods[name] });
	const button = (
		k: BarKey,
		label: string,
		name: string,
		className = "trm-k",
	) => (
		<button
			type="button"
			className={className}
			aria-label={name}
			disabled={disabled}
			onClick={() => press(k)}
		>
			{label}
		</button>
	);

	return (
		<fieldset
			className="trm-keys"
			aria-label="Terminal keys"
			onMouseDown={(event) => event.preventDefault()}
		>
			<div className="trm-keys-s">
				{button("esc", "Esc", "Escape")}
				{button("tab", "Tab", "Tab")}
				<button
					type="button"
					className="trm-k"
					aria-pressed={mods.ctrl}
					disabled={disabled}
					onClick={() => toggle("ctrl")}
				>
					Ctrl
				</button>
				<button
					type="button"
					className="trm-k"
					aria-pressed={mods.alt}
					disabled={disabled}
					onClick={() => toggle("alt")}
				>
					Alt
				</button>
				{button("left", "←", "Left arrow", "trm-k is-arrow")}
				{button("down", "↓", "Down arrow", "trm-k is-arrow")}
				{button("up", "↑", "Up arrow", "trm-k is-arrow")}
				{button("right", "→", "Right arrow", "trm-k is-arrow")}
				{button("pipe", "|", "Pipe")}
				{button("tilde", "~", "Tilde")}
				{button("slash", "/", "Slash")}
				{button("dash", "-", "Dash")}
				{button("underscore", "_", "Underscore")}
				{button("ctrlc", "Ctrl+C", "Control C", "trm-k is-danger")}
			</div>
		</fieldset>
	);
}
