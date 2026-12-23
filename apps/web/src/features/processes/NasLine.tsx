import type { NasAnswer } from "@neo/shared";
import clsx from "clsx";
import { useRef } from "react";
import { lineSubject, nasLine } from "./nas-texts";

/**
 * The one quiet line above the process list (design 5.2): whether this server uses the NAS, and who does. It opens the NAS
 * part. Its place is as high without a sentence as with one, so the list under it does not move.
 */
export function NasLine({
	answer,
	stale,
	onOpen,
}: {
	/** Null while the server has not sent anything. */
	answer: NasAnswer | null;
	/** The list is old: the line is dimmed with it. */
	stale: boolean;
	onOpen: () => void;
}) {
	const line = answer ? nasLine(answer) : null;
	// what a screen reader was told last: it is told again when the subject changes, not at every rate
	const said = useRef({ subject: "", text: "" });
	if (answer && line) {
		const subject = lineSubject(answer);
		if (said.current.subject !== subject)
			said.current = { subject, text: line.text };
	}
	// without a share there is no line at all
	if (answer?.state === "no-shares") return null;
	return (
		<div className="prc-nasline">
			{line ? (
				<button
					type="button"
					className={clsx("prc-nl", stale && "prc-stale")}
					aria-label={`${line.text}, open NAS`}
					title={line.text}
					onClick={onOpen}
				>
					<i className="prc-dot" data-dot={line.dot} />
					<span className="prc-nl-text">{line.text}</span>
					<span className="prc-nl-go" aria-hidden="true">
						›
					</span>
				</button>
			) : null}
			<span className="sr-only" role="status">
				{said.current.text}
			</span>
		</div>
	);
}
