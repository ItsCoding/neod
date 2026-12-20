import type { FullAnswer } from "@neo/server";
import { useState } from "react";
import { sizeText } from "./size";

export const FOLD_LINES = 12;
/** What a fetched whole text folds to: far more than the 12 lines of a cut one, still far below the whole. */
export const FETCHED_FOLD_LINES = 200;

type Whole = Extract<FullAnswer, { kind: "text" }>;

function failure(error: unknown): string {
	return error instanceof Error && error.message
		? error.message
		: "The text could not be loaded";
}

/**
 * Tool output as plain text (never Markdown or HTML), folded to its first lines with a button to show all.
 * `more` fetches the whole text from the server when the shown text was cut: "Show all" is then offered even for a short text.
 */
export function Folded({
	text,
	lines = FOLD_LINES,
	label = "lines",
	more,
	moreLabel = "Show all",
}: {
	text: string;
	lines?: number;
	label?: string;
	more?: () => Promise<FullAnswer>;
	moreLabel?: string;
}) {
	const [all, setAll] = useState(false);
	const [whole, setWhole] = useState<Whole | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const shown = whole?.text ?? text;
	const limit = whole ? FETCHED_FOLD_LINES : lines;
	const body = shown.replace(/\n$/, "");
	const rows = body.split("\n");
	const folded = !all && rows.length > limit;
	const fetchable = more !== undefined && whole === null;
	const load = async () => {
		if (!more || busy) return;
		setBusy(true);
		setError(null);
		try {
			const answer = await more();
			if (answer.kind !== "text") throw new Error("Unexpected answer");
			setWhole(answer);
			setAll(false);
		} catch (e) {
			setError(failure(e));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="cv-fold">
			<pre className="cv-pre">
				{folded ? rows.slice(0, limit).join("\n") : body}
			</pre>
			{fetchable ? (
				<button
					type="button"
					className="cv-more"
					disabled={busy}
					onClick={load}
				>
					{busy ? "Loading" : moreLabel}
				</button>
			) : folded ? (
				<button type="button" className="cv-more" onClick={() => setAll(true)}>
					{`Show all ${rows.length} ${label}`}
				</button>
			) : null}
			{whole?.cut ? (
				<div className="cv-cap">{`The rest is in the terminal (${sizeText(whole.bytes)})`}</div>
			) : null}
			{error ? <div className="cv-warn">{error}</div> : null}
		</div>
	);
}
