// A block of an answer in the language "mermaid", drawn by the worker the Notes use (strict). The drawing is a picture from a
// blob address, so that nothing in it can act, follow a link or ask for anything outside. Its text is one button away, and
// stands there instead where it cannot be drawn. Nothing is drawn while the answer is still written.
import { createContext, useContext, useEffect, useState } from "react";
import type { CustomRendererProps } from "streamdown";
import { useAppliedTheme } from "@/features/notes/editor/applied-theme";
import { drawAnswerDiagram } from "@/features/notes/editor/diagram-draw";
import { visible } from "./results/text";
import "./results/results.css";

export const AnswerStreams = createContext(false);

/** The address of the drawing, null where it cannot be made, undefined until it is. */
function useDrawing(text: string, wanted: boolean): string | null | undefined {
	const theme = useAppliedTheme();
	const [made, setMade] = useState<string | null>();
	useEffect(() => {
		if (!wanted) return;
		let current = true;
		let url: string | undefined;
		void drawAnswerDiagram(text, theme).then((drawing) => {
			if (!current) return;
			if (drawing.ok)
				url = URL.createObjectURL(
					new Blob([drawing.svg], { type: "image/svg+xml" }),
				);
			setMade(url ?? null);
		});
		return () => {
			current = false;
			if (url) URL.revokeObjectURL(url);
		};
	}, [text, theme, wanted]);
	return made;
}

export function AnswerDiagram({ code, isIncomplete }: CustomRendererProps) {
	const streams = useContext(AnswerStreams) || isIncomplete;
	const text = code.replace(/\n+$/, "");
	const url = useDrawing(text, !streams);
	const [asText, setAsText] = useState(false);
	const broken = !streams && url === null;
	const drawn = !streams && typeof url === "string";
	return (
		<div className="asst-res asst-dia">
			<div className="asst-res-h">
				<span className="asst-res-m">
					{broken
						? "This diagram cannot be drawn. Here is its text."
						: "Diagram"}
				</span>
				{drawn ? (
					<button
						type="button"
						className="asst-res-btn"
						onClick={() => setAsText((value) => !value)}
					>
						{asText ? "Show diagram" : "Show text"}
					</button>
				) : null}
			</div>
			{drawn && !asText ? (
				<div className="asst-dia-draw">
					<img alt="Diagram, drawn from the answer" src={url} />
				</div>
			) : (
				<pre>{visible(text)}</pre>
			)}
		</div>
	);
}
