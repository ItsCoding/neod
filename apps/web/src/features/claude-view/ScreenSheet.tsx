import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";

const CHANGED = "The terminal screen changed. Close it in the terminal.";

interface Peeked {
	text: string;
	sum: string;
	stable: boolean;
	/** One of Claude Code's own panels is open: only then can it be closed from here. */
	panel: boolean;
}

function messageOf(cause: unknown, fallback: string): string {
	return cause instanceof Error && cause.message !== ""
		? cause.message
		: fallback;
}

/**
 * The pane of the session as text, for what only the terminal screen shows (a panel a command opened, a menu). It reads the screen
 * when it opens and again on "Refresh". Closing the panel presses Escape on the server, and only while the screen is still the one
 * that was read (its checksum): anything else is left to the owner in the terminal.
 */
export function ScreenSheet({
	sessionId,
	onClose,
	onSwitchToTerminal,
}: {
	sessionId: string;
	onClose: () => void;
	onSwitchToTerminal: () => void;
}) {
	const [peeked, setPeeked] = useState<Peeked | null>(null);
	const [loading, setLoading] = useState(true);
	const [problem, setProblem] = useState<string | null>(null);
	const [closing, setClosing] = useState(false);
	// the newest read wins; the answer of an older one is dropped
	const ticket = useRef(0);

	const read = useCallback(async () => {
		const mine = ++ticket.current;
		setLoading(true);
		setProblem(null);
		try {
			const answer = await trpcClient.terminal.claude.peek.query({
				id: sessionId,
			});
			if (ticket.current === mine) setPeeked(answer);
		} catch (cause) {
			if (ticket.current === mine) {
				setPeeked(null);
				setProblem(messageOf(cause, "The terminal screen could not be read."));
			}
		} finally {
			if (ticket.current === mine) setLoading(false);
		}
	}, [sessionId]);

	useEffect(() => {
		void read();
		return () => {
			ticket.current += 1;
		};
	}, [read]);

	const close = async () => {
		if (!peeked || closing) return;
		setClosing(true);
		setProblem(null);
		try {
			const answer = await trpcClient.terminal.claude.closeOverlay.mutate({
				id: sessionId,
				sum: peeked.sum,
			});
			if (answer.ok) {
				onClose();
				return;
			}
			setProblem(
				answer.reason === "screen-changed"
					? CHANGED
					: answer.reason === "no-panel"
						? "No panel is open any more."
						: (answer.hint ?? "The panel could not be closed from here."),
			);
		} catch (cause) {
			setProblem(
				neoCode(cause) !== undefined
					? messageOf(cause, "The panel could not be closed from here.")
					: "The panel could not be closed from here.",
			);
		} finally {
			setClosing(false);
		}
	};

	return (
		<section className="cv-screen" aria-label="Terminal screen">
			<div className="cv-screen-h">
				<b>Terminal screen</b>
				<span className="grow" />
				<Button
					size="sm"
					variant="ghost"
					disabled={loading}
					onClick={() => void read()}
				>
					Refresh
				</Button>
			</div>
			{peeked ? (
				<pre
					className="cv-pre cv-screen-pre scroll-thin"
					data-stable={peeked.stable}
				>
					{peeked.text === "" ? "(the screen is empty)" : peeked.text}
				</pre>
			) : loading ? (
				<div className="cv-screen-note" role="status">
					Reading the screen…
				</div>
			) : null}
			{peeked && !peeked.stable ? (
				<div className="cv-comp-hint">
					The screen is still changing. Refresh in a moment.
				</div>
			) : null}
			{problem ? (
				<div className="cv-warn" role="alert">
					{problem}
				</div>
			) : null}
			<div className="cv-screen-f">
				{peeked?.panel && peeked.stable ? (
					<Button
						size="sm"
						variant="primary"
						disabled={closing}
						onClick={() => void close()}
					>
						Close the panel in the terminal
					</Button>
				) : null}
				<Button size="sm" variant="ghost" onClick={onSwitchToTerminal}>
					Open the terminal
				</Button>
				<span className="grow" />
				<Button size="sm" variant="ghost" onClick={onClose}>
					Done
				</Button>
			</div>
		</section>
	);
}
