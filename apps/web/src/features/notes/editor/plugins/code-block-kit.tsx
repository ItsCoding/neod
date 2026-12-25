import { CodeBlockRules } from "@platejs/code-block";
import {
	CodeBlockPlugin,
	CodeLinePlugin,
	CodeSyntaxPlugin,
} from "@platejs/code-block/react";
import { common, createLowlight } from "lowlight";
import { KEYS } from "platejs";
import {
	CodeBlockElement,
	CodeLineElement,
	CodeSyntaxLeaf,
} from "@/features/notes/editor/ui/code-block-node";
import { guarded } from "@/features/notes/editor/ui/guard";

const lowlight = createLowlight(common);

export const CodeBlockKit = [
	CodeBlockPlugin.configure({
		inputRules: [CodeBlockRules.markdown({ on: "match" })],
		node: { component: guarded(CodeBlockElement) },
		options: { lowlight },
		shortcuts: { toggle: { keys: "mod+alt+8" } },
		handlers: {
			// Tab indents in a block of code, so its "To terminal" needs keys of its own: Alt+Enter.
			onKeyDown: ({ editor, event }) => {
				if (event.key !== "Enter" || !event.altKey) return;
				if (event.ctrlKey || event.metaKey || event.shiftKey) return;
				const found = editor.api.above({
					match: { type: editor.getType(KEYS.codeBlock) },
				});
				const button =
					found &&
					editor.api
						.toDOMNode(found[0])
						?.querySelector<HTMLButtonElement>("button[data-to-terminal]");
				if (!button) return;
				event.preventDefault();
				button.click();
				return true;
			},
		},
	}),
	CodeLinePlugin.withComponent(CodeLineElement),
	CodeSyntaxPlugin.withComponent(CodeSyntaxLeaf),
];
