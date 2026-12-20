import { useState } from "react";
import type { StepView } from "./run-view";

/** Where the click ring goes on a screenshot of `width` x `height` pixels, in percent of the picture. Clamped to the picture; null when the step has no click or the size is unknown. */
export function markerPosition(
	step: Pick<StepView, "x" | "y">,
	size: { width: number; height: number } | null,
): { left: number; top: number } | null {
	if (step.x === null || step.y === null) return null;
	if (!size || size.width <= 0 || size.height <= 0) return null;
	const clamp = (value: number) => Math.min(100, Math.max(0, value));
	return {
		left: clamp((step.x / size.width) * 100),
		top: clamp((step.y / size.height) * 100),
	};
}

/**
 * One step of the Assistant at a screen: the real screenshot the model saw (`GET /api/assistant/shots/:id.png`) with the click
 * drawn on it from the step's own coordinates, and the step number. A compact thumbnail that enlarges on click.
 */
export function StepCard({
	step,
	url,
}: {
	step: StepView;
	/** The screenshot's address, from `AssistantApi.shotUrl`; undefined when the step took none. */
	url: string | undefined;
}) {
	const [big, setBig] = useState(false);
	const [size, setSize] = useState<{ width: number; height: number } | null>(
		null,
	);
	const [broken, setBroken] = useState(false);
	const marker = markerPosition(step, size);
	const where =
		step.x !== null && step.y !== null
			? `click (${step.x}, ${step.y})`
			: "looked, no click";
	return (
		<figure className={`asst-step${big ? " is-big" : ""}`}>
			<div className="asst-step-h">
				<span className="asst-sn">{step.stepNo}</span>
				<b>{step.label || `Step ${step.stepNo}`}</b>
				<span className="dim">{step.machine}</span>
			</div>
			{url && !broken ? (
				<button
					type="button"
					className="asst-shot"
					aria-label={`Screenshot of step ${step.stepNo}, ${big ? "shrink" : "enlarge"}`}
					onClick={() => setBig((value) => !value)}
				>
					<img
						src={url}
						alt={`Screen of ${step.machine} at step ${step.stepNo}`}
						onLoad={(event) =>
							setSize({
								width: event.currentTarget.naturalWidth,
								height: event.currentTarget.naturalHeight,
							})
						}
						onError={() => setBroken(true)}
					/>
					{marker ? (
						<i
							className="asst-mk"
							style={{ left: `${marker.left}%`, top: `${marker.top}%` }}
						>
							<b>{step.stepNo}</b>
						</i>
					) : null}
				</button>
			) : (
				<div className="asst-shot is-none">
					{step.shotId === null
						? "No screenshot for this step."
						: "The screenshot is not available."}
				</div>
			)}
			<figcaption className="asst-step-f">
				<span>{where}</span>
			</figcaption>
		</figure>
	);
}
