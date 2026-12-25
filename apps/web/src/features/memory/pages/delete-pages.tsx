// What a deletion does to the written pages, said in the dialogs that delete and forget, with the two choices about the
// owner's own words. The counts are neod's.

import type { MemoryDeleteSize, MemoryPageChoice } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Checkbox } from "@/components/ui/fields";
import { plural } from "../model";

export type PageCounts = Pick<
	MemoryDeleteSize,
	"paragraphs" | "pages" | "mine" | "taken"
>;

/** The two choices as they start: the owner's words are kept, unless a box says otherwise. */
export function usePageChoice(counts: PageCounts, choose: boolean) {
	const [keepMine, setKeepMine] = useState(true);
	const [takenToo, setTakenToo] = useState(false);
	// only what a box was shown for is sent; without it neod keeps the owner's words
	const choice: MemoryPageChoice = {
		...(choose && counts.mine ? { keepMine } : {}),
		...(choose && counts.taken ? { takenToo } : {}),
	};
	return { choice, keepMine, setKeepMine, takenToo, setTakenToo };
}

/** A line of the list of what goes. */
export function PagesLine({ counts }: { counts: PageCounts }) {
	if (!counts.paragraphs) return null;
	return (
		<li>
			<Icon name="file-text" size="sm" />
			<span>
				{plural(counts.paragraphs, "paragraph")} neod wrote, on{" "}
				{plural(counts.pages ?? 0, "page")} in Notes
				{counts.taken && counts.taken <= counts.paragraphs
					? ` (${counts.taken} of them you took over)`
					: ""}
			</span>
		</li>
	);
}

export function PageChoices({
	counts,
	choose,
	state,
}: {
	counts: PageCounts;
	/** A whole project or everything goes: the owner says what becomes of their own words. */
	choose: boolean;
	state: ReturnType<typeof usePageChoice>;
}) {
	const { paragraphs = 0, mine = 0, taken = 0 } = counts;
	if (!choose)
		return mine || taken ? (
			<p className="mm-p">What you wrote yourself stays.</p>
		) : null;
	if (!paragraphs && !mine && !taken) return null;
	return (
		<div className="stack-8 mm-choices">
			{mine ? (
				<Checkbox
					checked={state.keepMine}
					onChange={(event) => state.setKeepMine(event.target.checked)}
					label="Keep what I wrote"
					desc={
						state.keepMine
							? `${plural(mine, "page")} you wrote on: each becomes an ordinary note outside Memory, with only your text.`
							: `Your own text on ${plural(mine, "page")} is deleted too.`
					}
				/>
			) : null}
			{taken ? (
				<Checkbox
					checked={state.takenToo}
					onChange={(event) => state.setTakenToo(event.target.checked)}
					label="Also delete what I took over from neod"
					desc={`${plural(taken, "paragraph")} you made your own with Edit. Without the tick they stay.`}
				/>
			) : null}
			{paragraphs ? (
				<p className="mm-p">What you wrote on a topic page stays there.</p>
			) : null}
		</div>
	);
}
