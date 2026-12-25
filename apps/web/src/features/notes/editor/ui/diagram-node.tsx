// A code block in the language "mermaid": its text on the left, the drawing on the right. The drawing is a picture from a
// blob address, so that nothing in it can act; the text stays the thing that is stored and edited.
import { DIFF_KEY } from "@neo/shared";
import { PathApi, type TElement } from "platejs";
import {
	PlateElement,
	type PlateElementProps,
	useEditorSelector,
	usePluginOption,
} from "platejs/react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { Button } from "@/features/notes/editor/ui/button";
import { type Drawing, drawDiagram } from "../diagram-draw";
import { sideOf } from "../drawn-transforms";
import { keyOf, RevealPlugin } from "../reveal";
import {
	useAppliedTheme,
	useReconnects,
	useSeen,
	useShowsAll,
} from "../use-drawn";
import "./drawn.css";

/** The pause in typing after which the drawing is made again. */
const PAUSE_MS = 400;

function Picture({ text }: { text: string }) {
	const holder = useRef<HTMLDivElement>(null);
	const seen = useSeen(holder);
	const theme = useAppliedTheme();
	const [made, setMade] = useState<
		(Drawing & { url?: string }) | null | undefined
	>();
	const first = useRef(true);

	const again = useReconnects();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `again` asks once more
	useEffect(() => {
		if (!seen) return;
		if (!text.trim()) {
			setMade(null);
			return;
		}
		let current = true;
		const timer = setTimeout(
			() => {
				void drawDiagram(text, theme).then((drawing) => {
					if (!current) return;
					setMade(
						drawing.ok
							? {
									...drawing,
									url: URL.createObjectURL(
										new Blob([drawing.svg], { type: "image/svg+xml" }),
									),
								}
							: drawing,
					);
				});
			},
			first.current ? 0 : PAUSE_MS,
		);
		first.current = false;
		return () => {
			current = false;
			clearTimeout(timer);
		};
	}, [text, theme, seen, again]);

	// The address of a picture that is no longer shown is given back.
	const url = made?.ok ? made.url : undefined;
	useEffect(
		() => () => {
			if (url) URL.revokeObjectURL(url);
		},
		[url],
	);

	const kind = text.trim().split(/[\s\n]/)[0] ?? "";
	return (
		<div className="nt-diagram-draw" contentEditable={false} ref={holder}>
			{made === undefined ? (
				<p className="text-muted-foreground">Drawing…</p>
			) : made === null ? (
				<p className="text-muted-foreground">
					Write the diagram as text, for example: flowchart TD
				</p>
			) : made.ok ? (
				<img
					alt={`Diagram (${kind}), drawn from the text of this block`}
					src={made.url}
				/>
			) : (
				<div className="nt-diagram-fault" role="status">
					<b>Cannot draw this yet</b>
					<p>
						{made.line === undefined ? "" : `Line ${made.line}: `}
						{made.reason} The text is kept.
					</p>
				</div>
			)}
		</div>
	);
}

export function DiagramElement({
	tools,
	...props
}: PlateElementProps & {
	/** The language and copy buttons of the code block. */
	tools: ReactNode;
}) {
	const element = props.element as TElement;
	const showsAll = useShowsAll();
	const [only, setOnly] = useState(false);
	const holdsCursor = useEditorSelector(
		(editor) => {
			const at = editor.api.findPath(element);
			const cursor = editor.selection?.anchor.path;
			return !!at && !!cursor && PathApi.isAncestor(at, cursor);
		},
		[element],
	);
	// The search shows a match in the text.
	const revealed = usePluginOption(RevealPlugin, "open").includes(
		keyOf(element),
	);
	const textHidden = only && !holdsCursor && !showsAll && !revealed;
	// The page as it is; a comparison of versions draws the newer of its two, or what was removed.
	const linesOf = (without: "added" | "removed") =>
		element.children
			.filter((line) => (line as Record<string, unknown>)[DIFF_KEY] !== without)
			.map((line) => sideOf(line, without))
			.join("\n");
	const text = linesOf("removed").trim()
		? linesOf("removed")
		: linesOf("added");

	return (
		<PlateElement {...props} className="notes-code py-1.5">
			<div className="nt-diagram">
				<div className="nt-diagram-head" contentEditable={false}>
					<span className="nt-diagram-name">Diagram (Mermaid)</span>
					<span className="flex-1" />
					<Button
						className="h-6 px-2 text-xs"
						onClick={() => setOnly(!only)}
						variant="ghost"
					>
						{only ? "Show the text too" : "Show only the drawing"}
					</Button>
					{tools}
				</div>
				<div
					className={textHidden ? "nt-diagram-body is-only" : "nt-diagram-body"}
				>
					<pre className={textHidden ? "nt-folded" : "nt-diagram-text"}>
						<code>{props.children}</code>
					</pre>
					<Picture text={text} />
				</div>
			</div>
		</PlateElement>
	);
}
