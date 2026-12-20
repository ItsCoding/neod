import { useState } from "react";
import { Icon } from "@/components/icons";
import { type ToolView, toolDetail, toolLabel, toolResult } from "./tools";

/** A tool call as one compact line (verb, target, result) that expands to its input and result. All text, never markup. */
export function ToolRow({ view }: { view: ToolView }) {
	const [open, setOpen] = useState(false);
	const { verb, target } = toolLabel(view);
	return (
		<div className="asst-m-tool">
			<button
				type="button"
				className={`asst-tool is-${view.state === "running" ? "run" : view.state === "failed" || view.state === "denied" || view.state === "stopped" ? "fail" : "ok"}`}
				aria-expanded={open}
				onClick={() => setOpen((value) => !value)}
			>
				<span className="asst-ti">
					<Icon
						name={view.state === "running" ? "loader" : "wrench"}
						spin={view.state === "running"}
					/>
				</span>
				<span className="asst-tv">{verb}</span>
				{target ? <span className="asst-tt">{target}</span> : null}
				<span className="asst-tr">{toolResult(view)}</span>
				<span className="asst-tc">
					<Icon name="chevron-right" />
				</span>
			</button>
			{open ? <div className="asst-tx">{toolDetail(view)}</div> : null}
		</div>
	);
}
