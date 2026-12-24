// Draws the marks of `diffPages` in the editor: colour, a line through or under the text, a sign beside a block and a word
// for screen readers. A comparison is only ever shown in the viewer, which cannot be written to.
import { DIFF_ATTRIBUTES_KEY, DIFF_KEY } from "@neo/shared";
import {
	createPlatePlugin,
	PlateLeaf,
	type PlateLeafProps,
	type RenderNodeWrapper,
} from "platejs/react";
import { createContext, type ReactNode, useContext } from "react";

type Mark = "added" | "removed" | "changed";

const SIGN: Record<Mark, string> = { added: "+", removed: "−", changed: "~" };
const WORD: Record<Mark, string> = {
	added: "Added: ",
	removed: "Removed: ",
	changed: "Changed: ",
};

/** The mark of the added or removed part around: what is inside it is not marked a second time. */
const Within = createContext<Mark | null>(null);

function markOf(element: Record<string, unknown>): Mark | null {
	const mark = element[DIFF_KEY];
	if (mark === "added" || mark === "removed") return mark;
	// A block that changed only inside shows it there.
	return mark === "changed" && element[DIFF_ATTRIBUTES_KEY] ? "changed" : null;
}

function Marked({
	mark,
	inline,
	children,
}: {
	mark: Mark;
	inline: boolean;
	children: ReactNode;
}) {
	const around = useContext(Within);
	if (around === mark) return <>{children}</>;
	const Tag = inline ? "span" : "div";
	return (
		<Within.Provider value={mark === "changed" ? around : mark}>
			<Tag className={`nt-diff is-${mark}${inline ? " is-inline" : ""}`}>
				{inline ? null : (
					<span aria-hidden className="nt-diff-sign" contentEditable={false}>
						{SIGN[mark]}
					</span>
				)}
				<span className="sr-only" contentEditable={false}>
					{WORD[mark]}
				</span>
				{children}
			</Tag>
		</Within.Provider>
	);
}

/** These cannot have a box around them: a row's cells and a column's blocks are marked instead, a cell inside itself. */
const NO_BOX = new Set(["tr", "column", "td", "th"]);
const CELLS = new Set(["td", "th"]);

const around: RenderNodeWrapper = ({ editor, element }) => {
	const mark = markOf(element);
	if (!mark || NO_BOX.has(element.type as string)) return;
	const inline = editor.api.isInline(element);
	return (props) => (
		<Marked inline={inline} mark={mark}>
			{props.children}
		</Marked>
	);
};

const inside: RenderNodeWrapper = ({ element }) => {
	const mark = markOf(element);
	if (!mark || !CELLS.has(element.type as string)) return;
	return (props) => (
		<Marked inline={false} mark={mark}>
			{props.children}
		</Marked>
	);
};

const TAG = { added: "ins", removed: "del", changed: "mark" } as const;

function DiffLeaf(props: PlateLeafProps) {
	const mark = props.leaf[DIFF_KEY] as Mark | "same";
	const outer = useContext(Within);
	if (mark === "same" || mark === outer || props.text.text === "")
		return <PlateLeaf {...props} />;
	return (
		<PlateLeaf {...props} as={TAG[mark]} className={`nt-diff-text is-${mark}`}>
			<span className="sr-only" contentEditable={false}>
				{WORD[mark]}
			</span>
			{props.children}
		</PlateLeaf>
	);
}

export const DiffKit = [
	createPlatePlugin({
		key: DIFF_KEY,
		node: { isLeaf: true },
		render: { aboveNodes: around, belowNodes: inside },
	}).withComponent(DiffLeaf),
];
