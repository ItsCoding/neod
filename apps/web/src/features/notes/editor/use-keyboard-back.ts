import { useEditorRef } from "platejs/react";
import { useLayoutEffect, useRef } from "react";
import { focusText } from "./focus-text";

/**
 * For something in the page that holds the keyboard and takes itself away (the field of a "/" or "@" list): call the
 * returned function, and the keyboard is back in the text the moment it is gone. Not on a timer, which a key can
 * overtake, and not before it is gone, when leaving its field would still count as closing it a second time.
 */
export function useKeyboardBack() {
	const editor = useEditorRef();
	const wanted = useRef(false);
	useLayoutEffect(
		() => () => {
			if (wanted.current) queueMicrotask(() => focusText(editor));
		},
		[editor],
	);
	return () => {
		wanted.current = true;
	};
}
