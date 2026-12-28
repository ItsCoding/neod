// How full the model's context is: a small ring by the input, and a card with the numbers. The limit is the one of
// `MODEL_CONTEXT_TOKENS`; for a model that has none neod says so and shows no share.

import { type AssistantModel, MODEL_CONTEXT_TOKENS } from "@neo/shared";
import { useEffect, useState } from "react";
import { Sheet } from "@/components/ui/dialog";
import { formatMicros } from "./money";

/** From this share on the ring is highlighted. */
const NEARLY_FULL = 80;
const AROUND = 2 * Math.PI * 7;

export function ContextRing({
	used,
	model,
	costMicros,
	phone,
}: {
	/** The tokens of the chat's last request. */
	used: number;
	model: AssistantModel;
	costMicros: number;
	phone: boolean;
}) {
	const [open, setOpen] = useState(false);
	useEffect(() => {
		if (!open) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setOpen(false);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open]);
	const limit = MODEL_CONTEXT_TOKENS[model];
	const percent =
		limit === undefined
			? null
			: Math.min(100, Math.round((used / limit) * 100));
	const high = percent !== null && percent >= NEARLY_FULL;
	const name =
		percent === null ? "Context, limit not known" : `Context ${percent}% full`;
	const share = percent === null ? "Limit not known" : `${percent}% full`;
	const body = (
		<>
			{percent !== null ? (
				<div className="asst-ctx-track">
					<span
						className={high ? "is-warn" : ""}
						style={{ width: `${percent}%` }}
					/>
				</div>
			) : null}
			<dl>
				<dt>Tokens used</dt>
				<dd>{used.toLocaleString("en-US")}</dd>
				<dt>Limit</dt>
				<dd>{limit?.toLocaleString("en-US") ?? "not known"}</dd>
				<dt>Cost of this chat</dt>
				<dd>{formatMicros(costMicros)}</dd>
			</dl>
			<p>
				{percent === null
					? "neod does not know how much this model can hold, so it shows no share."
					: high
						? "This chat is nearly full. A new chat starts empty."
						: "How much of this chat the model can still hold."}
			</p>
		</>
	);
	return (
		<span className="asst-ctx">
			<button
				type="button"
				className={`asst-ring${high ? " is-high" : ""}`}
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-label={name}
				title={name}
				onClick={() => setOpen((value) => !value)}
			>
				<svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
					<circle
						cx="10"
						cy="10"
						r="7"
						className="asst-ring-track"
						{...(percent === null && { strokeDasharray: "2.2 2.2" })}
					/>
					{percent !== null ? (
						<circle
							cx="10"
							cy="10"
							r="7"
							className="asst-ring-fill"
							strokeDasharray={`${(AROUND * percent) / 100} ${AROUND}`}
							transform="rotate(-90 10 10)"
						/>
					) : null}
				</svg>
				{high ? <span>{percent}%</span> : null}
			</button>
			{phone ? (
				<Sheet
					open={open}
					onOpenChange={setOpen}
					title="Context"
					subtitle={share}
				>
					<div className="asst-ctx-body">{body}</div>
				</Sheet>
			) : open ? (
				<div className="asst-ctx-card" role="dialog" aria-label="Context">
					<div className="asst-ctx-h">
						<b>Context</b>
						<span>{share}</span>
					</div>
					{body}
					<button
						type="button"
						className="asst-res-btn"
						onClick={() => setOpen(false)}
					>
						Close
					</button>
				</div>
			) : null}
		</span>
	);
}
