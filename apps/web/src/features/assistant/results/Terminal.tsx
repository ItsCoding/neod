import type { ToolResultView } from "@neo/shared";
import { useLayoutEffect, useRef } from "react";
import { logTone } from "./outcome";
import { visible } from "./text";

/** A box of output opens at its end: the newest lines say how it went. */
function useOpenedAtEnd() {
	const box = useRef<HTMLPreElement>(null);
	useLayoutEffect(() => {
		if (box.current) box.current.scrollTop = box.current.scrollHeight;
	}, []);
	return box;
}

/** What is left out above the first line; it stays in sight while the box is scrolled. */
function Older({ note }: { note: string | null | undefined }) {
	return note ? <span className="asst-res-older">{note}</span> : null;
}

/** A command with what it printed, the two streams apart. */
export function CommandText({
	view,
	hideCommand = false,
	older,
}: {
	view: Extract<ToolResultView, { kind: "command" }>;
	/** The card around it shows the command already. */
	hideCommand?: boolean;
	older?: string | null;
}) {
	const failed = view.end !== "running" && !!view.exit;
	const box = useOpenedAtEnd();
	return (
		<pre className="asst-res-term" ref={box}>
			{view.command !== undefined && !hideCommand ? (
				<span className="asst-res-cmd">
					<b>$ </b>
					{visible(view.command)}
					{"\n"}
				</span>
			) : null}
			<Older note={older} />
			{view.out.map((line, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: lines of one stored result; they do not move
				<span key={`o${i}`}>
					{visible(line)}
					{"\n"}
				</span>
			))}
			{view.err.length > 0 ? (
				<span className="asst-res-stream">Error output{"\n"}</span>
			) : null}
			{view.err.map((line, i) => (
				<span
					// biome-ignore lint/suspicious/noArrayIndexKey: lines of one stored result; they do not move
					key={`e${i}`}
					className={failed ? "asst-res-err is-bad" : "asst-res-err is-warn"}
				>
					{visible(line)}
					{"\n"}
				</span>
			))}
		</pre>
	);
}

/** The lines of a log, a line with an error or a warning tinted: its own word says which, the colour only helps. */
export function LogText({
	lines,
	older,
}: {
	lines: readonly string[];
	older?: string | null;
}) {
	const box = useOpenedAtEnd();
	return (
		<pre className="asst-res-term" ref={box}>
			<Older note={older} />
			{lines.map((line, i) => {
				const text = visible(line);
				return (
					// biome-ignore lint/suspicious/noArrayIndexKey: lines of one stored result; they do not move
					<span key={i} className={logTone(text)}>
						{text}
						{"\n"}
					</span>
				);
			})}
		</pre>
	);
}
