// The owner's own blocks on a Memory page: marked as theirs, and where the night found that a sentence disagrees with a
// fact, the question under it. neod never changes these words.

import type { MemoryFlag } from "@neo/shared";
import { NodeApi, type TElement } from "platejs";
import {
	type PlateElementProps,
	type RenderNodeWrapper,
	useEditorRef,
	useEditorSelector,
	useReadOnly,
} from "platejs/react";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import {
	type MemoryPageNote,
	useMemoryNote,
} from "@/features/memory/pages/context";
import { flagsOf, TEXT_BLOCKS } from "@/features/memory/pages/model";
import { visible } from "@/features/memory/safe-text";
import { formatDate } from "@/lib/format";

/** Whose a block is, or null for one that is not marked: neod's reference, or nothing written in it. */
const kindOf = (node: unknown): "yours" | "changed" | null => {
	const element = node as TElement | undefined;
	if (!element || element.type === "memory_paragraph") return null;
	if (NodeApi.string(element).trim() === "") return null;
	return element.from ? "changed" : "yours";
};

function Disagreement({
	page,
	flag,
	onChange,
}: {
	page: MemoryPageNote;
	flag: MemoryFlag;
	/** Null where the page cannot be typed into. */
	onChange: (() => void) | null;
}) {
	const go = useGo();
	const fact = page.view?.sources.find((s) => s.id === flag.fact);
	return (
		<div className="mp-conflict" role="note" contentEditable={false}>
			<Icon name="alert-triangle" size="sm" />
			<div className="min0">
				<b>
					A newer fact says otherwise
					{fact ? ` (${formatDate(fact.happenedAt)})` : ""}
				</b>
				<p dir="auto">
					{fact ? `“${visible(fact.title ?? fact.text)}” ` : ""}
					neod did not change your sentence.
				</p>
				<div className="row g8 wrap-f">
					{onChange ? (
						<Button size="sm" variant="primary" onClick={onChange}>
							Change my sentence
						</Button>
					) : null}
					<Button size="sm" onClick={() => page.right(flag.id)}>
						My sentence is right
					</Button>
					<Button
						size="sm"
						variant="ghost"
						onClick={() => go(`/memory/facts/${flag.fact}`)}
					>
						See the fact
					</Button>
				</div>
			</div>
		</div>
	);
}

function OwnBlock({
	page,
	element,
	children,
}: {
	page: MemoryPageNote;
	element: TElement;
	children: ReactNode;
}) {
	const editor = useEditorRef();
	const readOnly = useReadOnly();
	const kind = kindOf(element);
	// the label stands once over blocks of one kind that follow each other
	const follows = useEditorSelector(
		(e) => {
			const at = e.api.findPath(element)?.[0];
			return at !== undefined && at > 0 && kindOf(e.children[at - 1]) === kind;
		},
		[element, kind],
	);
	const flags =
		kind && page.view && TEXT_BLOCKS.has(element.type)
			? flagsOf(page.view, NodeApi.string(element))
			: [];

	const change = () => {
		const at = editor.api.findPath(element);
		const end = at && editor.api.end(at);
		if (!end) return;
		editor.tf.select(end);
		editor.tf.focus();
	};

	return (
		<div
			className="mp-own"
			data-kind={kind ?? undefined}
			data-conflict={flags.length > 0 ? "" : undefined}
		>
			{kind && !follows ? (
				<div className="mp-own-h" contentEditable={false}>
					<Icon name="user" size="xs" />
					{kind === "changed"
						? "Changed by you. neod keeps your wording."
						: "Written by you"}
				</div>
			) : null}
			{children}
			{flags.map((flag) => (
				<Disagreement
					key={flag.id}
					page={page}
					flag={flag}
					onChange={readOnly ? null : change}
				/>
			))}
		</div>
	);
}

/** Around every top-level block of a Memory page but neod's own. Other notes are drawn as they are. */
export const MemoryOwnBlocks: RenderNodeWrapper = ({
	element,
	path,
}: PlateElementProps) => {
	const note = useMemoryNote();
	if (
		note?.kind !== "page" ||
		path.length !== 1 ||
		element.type === "memory_paragraph"
	)
		return;
	return (props) => (
		<OwnBlock page={note} element={props.element}>
			{props.children}
		</OwnBlock>
	);
};
