// Formulas, tabs and the typing shortcuts of the drawn things. Boxes are the callout (ui/box-node.tsx) and diagrams the
// code block (ui/diagram-node.tsx); how each is stored stands in drawn-transforms.ts.
import {
	ElementApi,
	KEYS,
	PathApi,
	type SlateEditor,
	type TElement,
} from "platejs";
import { createPlatePlugin } from "platejs/react";
import {
	insertAutoLine,
	keepingALine,
} from "@/features/notes/editor/auto-lines";
import {
	FormulaElement,
	InlineFormulaElement,
} from "@/features/notes/editor/ui/formula-node";
import { guarded } from "@/features/notes/editor/ui/guard";
import {
	TabElement,
	TabsElement,
	TabTitleElement,
} from "@/features/notes/editor/ui/tabs-node";
import {
	BOX_KINDS,
	insertInlineFormula,
	TAB,
	TAB_TITLE,
	TABS,
} from "../drawn-transforms";

const isType = (node: unknown, type: string) =>
	ElementApi.isElement(node) && node.type === type;

/** A formula with nothing in it is still something: it is not removed as an empty block. */
const holdsFormula = (node: unknown) =>
	isType(node, KEYS.equation) || isType(node, KEYS.inlineEquation);

const EquationPlugin = createPlatePlugin({
	key: KEYS.equation,
	node: { isElement: true, isVoid: true, component: guarded(FormulaElement) },
	handlers: {
		// Enter on a selected formula opens its field.
		onKeyDown: ({ editor, event }) => {
			if (event.key !== "Enter" || event.shiftKey || editor.api.isExpanded())
				return;
			const found = editor.api.node<TElement>({
				match: (n) => holdsFormula(n),
				voids: true,
			});
			if (!found || editor.dom.readOnly) return;
			event.preventDefault();
			const inside = editor.api.toDOMNode(found[0]);
			inside?.querySelector<HTMLButtonElement>("button.nt-math")?.click();
			return true;
		},
	},
}).overrideEditor(({ api: { isEmpty } }) => ({
	api: {
		isEmpty: (target, options) =>
			!holdsFormula(target) && isEmpty(target, options),
	},
}));

const InlineEquationPlugin = createPlatePlugin({
	key: KEYS.inlineEquation,
	node: {
		isElement: true,
		isInline: true,
		isVoid: true,
		component: guarded(InlineFormulaElement),
	},
});

/** The cursor does not rest in the name of a tab, which is not on the screen: it goes on past it. */
function leaveTitle(editor: SlateEditor, up: boolean) {
	const { selection } = editor;
	if (!selection || !editor.api.isCollapsed()) return;
	const title = editor.api.above<TElement>({
		at: selection.anchor,
		match: (n) => isType(n, TAB_TITLE),
		voids: true,
	});
	if (!title) return;
	const [, path] = title;
	// Upwards: out of the tabs. Downwards (or by a click): into the first block of the tab.
	const tabs = path.slice(0, -2);
	const point = up
		? PathApi.hasPrevious(tabs) &&
			editor.api.end(PathApi.previous(tabs) as number[])
		: editor.api.start(PathApi.next(path));
	if (point) editor.tf.select(point);
}

/** A paragraph at the edge of a tab: Backspace and Delete do not pull text over the edge. */
function atTabEdge(editor: SlateEditor, edge: "start" | "end") {
	if (!editor.selection || !editor.api.isCollapsed()) return false;
	const block = editor.api.block<TElement>();
	if (!block) return false;
	const [node, path] = block;
	if (node.type !== KEYS.p || node[KEYS.listType] || node.indent) return false;
	const [parent] = editor.api.node<TElement>(PathApi.parent(path)) ?? [];
	if (parent?.type !== TAB) return false;
	if (
		!editor.api[edge === "start" ? "isStart" : "isEnd"](
			editor.selection.anchor,
			path,
		)
	)
		return false;
	return edge === "start"
		? isType(parent.children[(path.at(-1) as number) - 1], TAB_TITLE)
		: path.at(-1) === parent.children.length - 1;
}

const TabsPlugin = createPlatePlugin({
	key: TABS,
	node: { isElement: true, isContainer: true, component: guarded(TabsElement) },
	handlers: {
		// Alt+F10, the usual key for a toolbar: from inside a tab to the bar of the nearest tabs.
		onKeyDown: ({ editor, event }) => {
			if (event.key !== "F10" || !event.altKey) return;
			const [tabs] = editor.api.above({ match: { type: TABS } }) ?? [];
			const shown = tabs
				? editor.api
						.toDOMNode(tabs)
						?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
				: null;
			if (!shown) return;
			event.preventDefault();
			shown.focus();
		},
	},
}).overrideEditor(
	({ editor, tf: { apply, deleteBackward, deleteForward } }) => ({
		transforms: {
			apply: (operation) => {
				const before = editor.selection?.anchor.path;
				apply(operation);
				if (operation.type !== "set_selection") return;
				const after = editor.selection?.anchor.path;
				const up = !!before && !!after && PathApi.isBefore(after, before);
				queueMicrotask(() => leaveTitle(editor, up));
			},
			deleteBackward: (unit) => {
				if (atTabEdge(editor, "start")) return;
				deleteBackward(unit);
			},
			deleteForward: (unit) => {
				if (atTabEdge(editor, "end")) return;
				deleteForward(unit);
			},
		},
	}),
);

const TabPlugin = createPlatePlugin({
	key: TAB,
	node: { isElement: true, isContainer: true, component: guarded(TabElement) },
}).overrideEditor(({ editor, tf: { apply, normalizeNode } }) => ({
	transforms: {
		apply: (operation) =>
			keepingALine(editor as never, operation, apply, TAB, 2),
		// A tab keeps a line to write in, also when its last block is moved out of it.
		normalizeNode: (entry, options) => {
			const [node, path] = entry as [TElement, number[]];
			if (node.type === TAB && node.children.length === 1) {
				// The device that emptied it puts the line in (below); one only hears of it, and that line follows at
				// once. Still without one after a while, this device puts it in.
				const ref = editor.api.pathRef(path);
				setTimeout(() => {
					const at = ref.unref();
					const [now] = at ? (editor.api.node<TElement>(at) ?? []) : [];
					if (now?.type === TAB && now.children.length === 1)
						insertAutoLine(editor as never, [...(at as number[]), 1]);
				}, 300);
			}
			normalizeNode(entry, options);
		},
	},
}));

const TabTitlePlugin = createPlatePlugin({
	key: TAB_TITLE,
	node: { isElement: true, isVoid: true, component: guarded(TabTitleElement) },
});

const BOX_TYPED = new RegExp(`^:::(${BOX_KINDS.join("|")})$`);
/** The shorter words of the "/" menu. */
const BOX_WORD: Record<string, string> = {
	"!note": "note",
	"!tip": "tip",
	"!warn": "warning",
	"!danger": "danger",
	"!ok": "success",
};

/**
 * Typing shortcuts: `!tip` or `:::tip` and a space makes a box, `+` and a space on an empty line a fold-out, `$$` and a space on an empty line a formula block, `$$x^2$$` a formula
 * in the line.
 */
const ShortcutsPlugin = createPlatePlugin({
	key: "drawnShortcuts",
}).overrideEditor(({ editor, tf: { insertText } }) => ({
	transforms: {
		insertText: (value, options) => {
			const run = () => insertText(value, options);
			const { selection } = editor;
			if (
				options?.at ||
				!selection ||
				!editor.api.isCollapsed() ||
				(value !== " " && value !== "$") ||
				editor.api.some({ match: { type: editor.getType(KEYS.codeBlock) } })
			)
				return run();
			const block = editor.api.block<TElement>();
			if (!block) return run();
			const [node, path] = block;
			const from = editor.api.start(path);
			const before = from
				? editor.api.string({ anchor: from, focus: selection.anchor })
				: "";
			if (value === " ") {
				const kind = BOX_TYPED.exec(before)?.[1] ?? BOX_WORD[before];
				const whole =
					node.type === KEYS.p && editor.api.string(path) === before;
				const fold = before === "+";
				if (!whole || (!kind && !fold && before !== "$$")) return run();
				editor.tf.delete({
					at: { anchor: from as never, focus: selection.anchor },
				});
				if (fold) {
					editor.tf.setNodes({ type: KEYS.toggle }, { at: path });
					return;
				}
				if (kind) {
					editor.tf.setNodes(
						{ type: KEYS.callout, variant: kind } as Partial<TElement>,
						{ at: path },
					);
					return;
				}
				const formula = {
					type: KEYS.equation,
					neoVoid: true,
					children: [{ text: "" }],
				};
				editor.tf.removeNodes({ at: path });
				editor.tf.insertNodes(formula, { at: path });
				editor.tf.select(path.concat(0));
				return;
			}
			// the closing "$" of "$$…$$", in one piece of text
			const leaf = editor.api.node<{ text: string }>(selection.anchor.path);
			const typed = leaf?.[0].text.slice(0, selection.anchor.offset) ?? "";
			const found = /\$\$([^$\n]+)\$$/.exec(typed);
			if (!found) return run();
			const start = {
				path: selection.anchor.path,
				offset: selection.anchor.offset - found[0].length,
			};
			editor.tf.delete({ at: { anchor: start, focus: selection.anchor } });
			insertInlineFormula(editor, found[1]);
			editor.tf.move({ unit: "offset" });
		},
	},
}));

export const DrawnKit = [
	EquationPlugin,
	InlineEquationPlugin,
	TabTitlePlugin,
	TabPlugin,
	TabsPlugin,
	ShortcutsPlugin,
];
