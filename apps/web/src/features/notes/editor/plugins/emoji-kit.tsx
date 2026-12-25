// The list of emojis under the cursor. Nothing but the typed text is in the page while it is open.
import { EmojiPlugin, placeOf, typedAsking } from "../emoji";
import { EmojiPopup } from "../ui/emoji-popup";

export const EmojiKit = [
	EmojiPlugin.configure({
		render: { afterEditable: EmojiPopup },
	}).overrideEditor(({ editor, getOption, setOption, tf: { insertText } }) => ({
		transforms: {
			insertText: (value, options) => {
				insertText(value, options);
				// Only what is typed here opens it, not what arrives from another device.
				if (options?.at || value.length !== 1) return;
				// (a ":" typed anew is a new asking, also where Escape closed one before)
				if (value === ":") setOption("closed", "");
				const asking = typedAsking(editor);
				if (asking && placeOf(asking) !== getOption("closed"))
					setOption("asking", asking);
			},
		},
	})),
];
