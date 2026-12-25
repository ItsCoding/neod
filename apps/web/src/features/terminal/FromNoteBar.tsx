// The arrival of a line from a note: typed at the prompt once the terminal is quiet, and said so below it.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import {
	claimFromNote,
	type FromNote,
	SHELLS,
	subscribeFromNote,
	takeFromNote,
	waitingFor,
} from "./from-note";

/** No output for this long: the prompt is there. */
const QUIET_MS = 500;
/** A terminal that keeps printing has a program at work; nothing is typed into that. */
const GIVE_UP_MS = 10_000;
const TICK_MS = 100;

/** Why a line that arrived was not typed. */
type Refused = "busy" | "unchecked" | "unseen" | "lost" | { program: string };
type Outcome = "put" | Refused;

export type FromNoteState = {
	/** What is shown below the terminal. */
	shown: { from: FromNote; state: Outcome | "waits" } | null;
	close: () => void;
	/** The owner's own input: once Enter is pressed the hint has said its part. */
	typed: (bytes: Uint8Array) => void;
};

export function useFromNote(
	sessionId: string,
	terminal: {
		interactive: boolean;
		/** Another device is in control. */
		mirror: boolean;
		ended: boolean;
		lastOutput: () => number;
		/** What runs in the session now; null when neod cannot see it. */
		program: () => Promise<string | null>;
		paste: (line: string) => void;
	},
): FromNoteState {
	const pending = useSyncExternalStore(subscribeFromNote, () =>
		waitingFor(sessionId),
	);
	const [done, setDone] = useState<{
		sessionId: string;
		from: FromNote;
		state: Outcome;
	} | null>(null);
	const current = useRef({ ...terminal, session: sessionId });
	current.current = { ...terminal, session: sessionId };
	const { interactive, ended } = terminal;

	useEffect(() => {
		if (!pending) return;
		claimFromNote(sessionId);
		if (ended) {
			takeFromNote(sessionId);
			return;
		}
		if (!interactive) return;
		const since = Date.now();
		const timer = setInterval(() => {
			const now = Date.now();
			const quiet = now - Math.max(current.current.lastOutput(), since);
			const late = now - since >= GIVE_UP_MS;
			if (quiet < QUIET_MS && !late) return;
			clearInterval(timer);
			const from = takeFromNote(sessionId);
			if (!from) return;
			const say = (state: Outcome) => setDone({ sessionId, from, state });
			if (late) return say("busy");
			// What runs there is asked again: it may have changed since the terminal was chosen.
			current.current
				.program()
				.then((runs) => {
					const there = current.current;
					if (there.session !== sessionId || !there.interactive)
						return say("lost");
					if (runs === null) {
						if (!from.unseen) return say("unseen");
					} else if (!SHELLS.test(runs)) return say({ program: runs });
					there.paste(from.line);
					say("put");
				})
				.catch(() => say("unchecked"));
		}, TICK_MS);
		return () => clearInterval(timer);
	}, [pending, interactive, ended, sessionId]);

	const shown = pending
		? terminal.mirror
			? { from: pending, state: "waits" as const }
			: null
		: done?.sessionId === sessionId
			? done
			: null;
	return {
		shown,
		close: () => {
			takeFromNote(sessionId);
			setDone(null);
		},
		typed: (bytes) => {
			if (done && bytes.includes(13)) setDone(null);
		},
	};
}

export function FromNoteBar({ note }: { note: FromNoteState }) {
	const go = useGo();
	const { shown } = note;
	if (!shown) return null;
	const { from, state } = shown;
	const notPut = `The line from “${from.page}” was not put here:`;
	const text =
		state === "put"
			? `Press Enter to run · Put here from “${from.page}”. neod did not run it.`
			: state === "waits"
				? `Take over to have the line from “${from.page}” put here.`
				: state === "busy"
					? `${notPut} the terminal is busy.`
					: state === "lost"
						? `${notPut} control of the terminal was lost.`
						: state === "unchecked"
							? `${notPut} neod could not check what runs there.`
							: state === "unseen"
								? `${notPut} neod cannot see what runs there.`
								: `${notPut} this terminal runs ${state.program}.`;
	return (
		<div className="trm-from-note" role="status">
			<span>{text}</span>
			{from.noteId ? (
				<Button
					onClick={() => go(`/notes/${from.noteId}`)}
					size="sm"
					variant="ghost"
				>
					Back to the note
				</Button>
			) : null}
			<Button
				aria-label="Close"
				icon="x"
				iconOnly
				onClick={note.close}
				size="sm"
				variant="ghost"
			/>
		</div>
	);
}
