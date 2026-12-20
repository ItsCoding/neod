import clsx from "clsx";
import { useState } from "react";
import {
	HELPER_KEYS,
	type HelperKey,
	type KeySpec,
} from "@/features/machines/console/keys";

type Key =
	{ label: string; helper: HelperKey } | { label: string; char: string };

const KEYS: Key[] = [
	{ label: "Esc", helper: "Esc" },
	{ label: "Tab", helper: "Tab" },
	{ label: "↑", helper: "Up" },
	{ label: "↓", helper: "Down" },
	{ label: "←", helper: "Left" },
	{ label: "→", helper: "Right" },
	{ label: "|", char: "|" },
	{ label: "~", char: "~" },
	{ label: "/", char: "/" },
	{ label: "-", char: "-" },
	{ label: "$", char: "$" },
	{ label: "&", char: "&" },
];

const specOf = (key: Key): KeySpec =>
	"helper" in key
		? HELPER_KEYS[key.helper]
		: { keysym: key.char.codePointAt(0) ?? 0, code: null };

/**
 * The keys a phone keyboard lacks (Esc, Tab, arrows, a few shell characters) and a sticky Ctrl. Ctrl stays on for the
 * next key only. Hidden above 720 px by `only-phone`.
 */
export function PhoneConsoleKeys({
	onKeys,
	disabled,
}: {
	onKeys: (keys: KeySpec[]) => void;
	disabled?: boolean;
}) {
	const [ctrl, setCtrl] = useState(false);
	const press = (key: Key) => {
		const spec = specOf(key);
		if (ctrl) {
			setCtrl(false);
			onKeys([
				{ ...HELPER_KEYS.Ctrl, down: true },
				spec,
				{ ...HELPER_KEYS.Ctrl, down: false },
			]);
		} else {
			onKeys([spec]);
		}
	};
	return (
		<div
			className="mch-keys only-phone"
			role="toolbar"
			aria-label="Helper keys"
		>
			<button
				type="button"
				className={clsx("mch-key", ctrl && "is-on")}
				aria-pressed={ctrl}
				disabled={disabled}
				onClick={() => setCtrl(!ctrl)}
			>
				Ctrl
			</button>
			{KEYS.map((key) => (
				<button
					key={key.label}
					type="button"
					className="mch-key"
					disabled={disabled}
					onClick={() => press(key)}
				>
					{key.label}
				</button>
			))}
		</div>
	);
}
