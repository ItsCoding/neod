// The arrival of a line from a note: typed at the prompt once the terminal is quiet, and said so below it.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import {
	type FromNote,
	subscribeFromNote,
	takeFromNote,
	waitingFor,
} from "./from-note";

/** No output for this long: the prompt is there. */
const QUIET_MS = 500;
/** A terminal that keeps printing has a program at work; nothing is typed into that. */
const GIVE_UP_MS = 10_000;
const TICK_MS = 100;

export type FromNoteState = {
	/** What is shown below the terminal. */
	shown: { from: FromNote; state: "put" | "waits" | "busy" } | null;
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
		paste: (line: string) => void;
	},
): FromNoteState {
	const pending = useSyncExternalStore(subscribeFromNote, () =>
		waitingFor(sessionId),
	);
	const [done, setDone] = useState<{
		sessionId: string;
		from: FromNote;
		state: "put" | "busy";
	} | null>(null);
	const current = useRef(terminal);
	current.current = terminal;
	const { interactive, ended } = terminal;

	useEffect(() => {
		if (!pending) return;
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
			if (!late) current.current.paste(from.line);
			setDone({ sessionId, from, state: late ? "busy" : "put" });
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
	const text =
		state === "put"
			? `Press Enter to run · Put here from “${from.page}”. neod did not run it.`
			: state === "waits"
				? `Take over to have the line from “${from.page}” put here.`
				: `The line from “${from.page}” was not put here: the terminal is busy.`;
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
