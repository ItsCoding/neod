import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Markdown } from "@/features/assistant/Markdown";
import { useLockTouch } from "./context";
import { ShownText } from "./ShownText";

// A plan is Markdown, and Markdown can hold text the page does not draw: an HTML comment, a link definition (also inside a quote or a
// list), the address of a link, the label of a code block, a footnote nobody refers to, the cells of a table beyond its header. A plan
// that Claude wrote after reading a hostile file can carry an instruction there, and the owner would approve the visible steps without
// ever seeing it. A list of such forms cannot be complete, so nothing is guessed: the plan is always shown as text first, every
// character of it (the server already made hidden characters visible), and the formatted view is the second view.

const MARKER = /⟨U\+[0-9A-F]{4,6}⟩/g;

/** The plan as the exact text that is approved, and a button for the formatted view. */
export function PlanBody({ plan }: { plan: string }) {
	const [formatted, setFormatted] = useState(false);
	const touch = useLockTouch();
	return (
		<>
			<div className="cv-cap" role="note">
				{formatted
					? "Formatting can hide parts of this plan. Show it as text to see all of it."
					: "This is the exact text of the plan. Formatting can hide parts of it, so the formatted view is a second view."}
			</div>
			{formatted ? (
				<Markdown>{plan}</Markdown>
			) : (
				<ShownText
					value={{
						text: plan,
						hidden: (plan.match(MARKER) ?? []).length,
						nonAscii: false,
					}}
				/>
			)}
			<Button
				size="sm"
				variant="secondary"
				onClick={() => {
					// the card changes its size: its answer buttons wait a moment, so the Approve that moves up is not tapped by mistake
					touch();
					setFormatted((on) => !on);
				}}
			>
				{formatted ? "Show as text" : "Show formatted"}
			</Button>
		</>
	);
}
