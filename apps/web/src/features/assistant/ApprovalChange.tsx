import { useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { visibleRaw } from "./results/text";

// What a card shows of a text that is about to change: the lines the server composed ("- " removed, "+ " added, "  " the line
// above them), in place of the input's JSON. All of them can be opened; a long change starts folded.

const FOLDED = 20;
const KIND: Record<string, string> = { "+": "is-add", "-": "is-del" };

export function ApprovalChange({
	lines,
	heading = "The change",
}: {
	lines: string[];
	heading?: string;
}) {
	const [open, setOpen] = useState(false);
	const shown = open ? lines : lines.slice(0, FOLDED);
	return (
		<div className="asst-sh asst-ch">
			<div className="asst-sh-h">
				<Icon name="edit" />
				{heading}
			</div>
			{lines.length === 0 ? (
				<div className="asst-ch-none">No line changes.</div>
			) : (
				<pre className="asst-ch-lines scroll-thin">
					{shown.map((line, i) => (
						<span
							// biome-ignore lint/suspicious/noArrayIndexKey: static, ordered lines
							key={i}
							className={`asst-ch-l ${KIND[line.charAt(0)] ?? "is-ctx"}`}
						>
							{visibleRaw(line)}
						</span>
					))}
				</pre>
			)}
			{lines.length > FOLDED ? (
				<Button variant="ghost" size="sm" onClick={() => setOpen(!open)}>
					{open ? "Show fewer lines" : `Show all ${lines.length} lines`}
				</Button>
			) : null}
		</div>
	);
}
