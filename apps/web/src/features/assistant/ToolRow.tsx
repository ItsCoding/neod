import { useState } from "react";
import { Icon } from "@/components/icons";
import { resultViewOf } from "./results/outcome";
import { ResultRow, WaitingJobRow } from "./results/ResultRow";
import { visible } from "./results/text";
import { rowLabel, type ToolView, toolDetail, toolResult } from "./tools";

/**
 * A tool call as one compact line (verb, target, result) that expands to what came of it. A call with a view shows that;
 * any other, and every call stored before there were views, its input and result as text. All text, never markup.
 */
export function ToolRow({ view, jobId }: { view: ToolView; jobId?: string }) {
	const result = resultViewOf(view);
	if (result) return <ResultRow tool={view} view={result} />;
	if (view.state === "running" && jobId !== undefined)
		return <WaitingJobRow tool={view} jobId={jobId} />;
	return <PlainRow view={view} />;
}

function PlainRow({ view }: { view: ToolView }) {
	const [open, setOpen] = useState(false);
	const { verb, target } = rowLabel(view);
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
				<span className="asst-tv">{visible(verb)}</span>
				{target ? <span className="asst-tt">{visible(target)}</span> : null}
				<span className="asst-tr">{visible(toolResult(view))}</span>
				<span className="asst-tc">
					<Icon name="chevron-right" />
				</span>
			</button>
			{open ? <div className="asst-tx">{visible(toolDetail(view))}</div> : null}
		</div>
	);
}
