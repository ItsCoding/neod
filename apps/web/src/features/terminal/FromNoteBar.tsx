// A line from a note, shown below the terminal. The owner sees what stands at the terminal and puts it there with the
// button. neod does not look at what runs there and types nothing by itself.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import {
	claimFromNote,
	FROM_NOTE_MS,
	type FromNote,
	subscribeFromNote,
	takeFromNote,
	waitingFor,
} from "./from-note";

/**
 * A double click or a second Enter within this is one; only then does the terminal get the keyboard after a key, so that
 * no press can both put the line and run it.
 */
const SETTLE_MS = 600;

/** `put`: typed once. `late`: it waited too long. `ready`: the button types it. */
type State = "ready" | "put" | "late" | "mirror" | "offline" | "ended";

export type FromNoteState = {
	/** What is shown below the terminal. */
	shown: { from: FromNote; state: State } | null;
	/** Types the line; `byKey`: the keyboard goes to the terminal a moment later, not at once. */
	put: (byKey: boolean) => void;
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
		paste: (line: string) => void;
		focus: () => void;
	},
): FromNoteState {
	const from = useSyncExternalStore(subscribeFromNote, () =>
		waitingFor(sessionId),
	);
	const [done, setDone] = useState<{
		from: FromNote;
		state: "put" | "late";
	} | null>(null);
	const last = useRef(0);
	const later = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => {
		if (from) claimFromNote(sessionId);
	}, [from, sessionId]);
	// not the keyboard of a page that was left
	useEffect(() => () => clearTimeout(later.current), []);

	const state: State = terminal.ended
		? "ended"
		: terminal.mirror
			? "mirror"
			: !terminal.interactive
				? "offline"
				: from && done?.from === from
					? done.state
					: "ready";

	return {
		shown: from && { from, state },
		put: (byKey) => {
			const now = Date.now();
			if (!from || !terminal.interactive || now - last.current < SETTLE_MS)
				return;
			last.current = now;
			if (now - from.at > FROM_NOTE_MS) {
				setDone({ from, state: "late" });
				return;
			}
			terminal.paste(from.line);
			setDone({ from, state: "put" });
			clearTimeout(later.current);
			if (byKey) later.current = setTimeout(terminal.focus, SETTLE_MS);
			else terminal.focus();
		},
		close: () => void takeFromNote(sessionId),
		typed: (bytes) => {
			if (from && done?.from === from && bytes.includes(13))
				takeFromNote(sessionId);
		},
	};
}

const WARNING =
	"Put it only at an empty prompt: a program or a question that waits for a key would take it as input.";
const TEXT: Record<State, string> = {
	ready: WARNING,
	put: `Press Enter to run. neod did not run it. If the line does not show, scroll down and put it again. ${WARNING}`,
	late: "It waited too long and was not put here. Use “To terminal” in the note again.",
	mirror: "Another device is in control. Take over to put it here.",
	offline: "Not connected. It can be put once the terminal is connected.",
	ended: "The session has ended, so it was not put here.",
};

export function FromNoteBar({ note }: { note: FromNoteState }) {
	const go = useGo();
	const bar = useRef<HTMLDivElement>(null);
	const button = useRef<HTMLButtonElement>(null);
	/** An Enter pressed on the button: only its release puts the line, so a held key types nothing into the terminal. */
	const down = useRef(false);
	const shown = note.shown;
	const offered = shown?.state === "ready" || shown?.state === "put";

	// The terminal takes Tab for itself, so the button has keys of its own, heard before the terminal hears them.
	useEffect(() => {
		const around = bar.current?.parentElement;
		if (!offered || !around) return;
		const lead = (event: KeyboardEvent) => {
			if (event.key !== "Enter" || !event.ctrlKey || !event.shiftKey) return;
			event.preventDefault();
			event.stopPropagation();
			button.current?.focus();
		};
		around.addEventListener("keydown", lead, true);
		return () => around.removeEventListener("keydown", lead, true);
	}, [offered]);

	if (!shown) return null;
	const { from, state } = shown;
	return (
		<div className="trm-from-note" ref={bar} role="status">
			<div>
				<span>From “{from.page}”:</span>
				<code>{from.line}</code>
				<small>{TEXT[state]}</small>
				{state === "ready" ? (
					<small className="trm-from-note-keys">
						Keyboard: Ctrl+Shift+Enter leads to the button.
					</small>
				) : null}
			</div>
			{offered ? (
				<Button
					// a click leaves the keyboard where it is
					onClick={() => note.put(false)}
					onKeyDown={(event) => {
						if (event.key !== "Enter") return;
						event.preventDefault();
						if (!event.repeat && !event.ctrlKey) down.current = true;
					}}
					onKeyUp={(event) => {
						if (event.key !== "Enter" || !down.current) return;
						down.current = false;
						note.put(true);
					}}
					onMouseDown={(event) => event.preventDefault()}
					ref={button}
					size="sm"
					variant="primary"
				>
					{state === "put" ? "Put it again" : "Put it at the prompt"}
				</Button>
			) : null}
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
