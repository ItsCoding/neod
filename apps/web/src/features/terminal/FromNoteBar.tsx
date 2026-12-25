// A line from a note, shown below the terminal. The owner sees what stands at the terminal and puts it there with the
// button. neod does not look at what runs there and types nothing by itself.
import { useEffect, useRef, useSyncExternalStore } from "react";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import {
	claimFromNote,
	FROM_NOTE_MS,
	type FromNote,
	type FromNoteOutcome,
	setFromNoteOutcome,
	subscribeFromNote,
	takeFromNote,
	waitingFor,
} from "./from-note";

/** A double click or a second Enter within this is one; after a key the terminal gets the keyboard no sooner. */
const SETTLE_MS = 600;

/** A key that makes a shell run the line at its prompt. */
const runs = (event: KeyboardEvent) =>
	event.key === "Enter" ||
	(event.ctrlKey && ["j", "m", "o"].includes(event.key.toLowerCase()));

/**
 * No key that was pressed before a line was put may run it: after `arm`, the repeats of such a key are swallowed, until
 * it is pressed anew somewhere else than on the button. The keyboard goes to the terminal only when no Enter is down.
 */
function useHeldKeys(focus: () => void) {
	const button = useRef<HTMLButtonElement>(null);
	const armed = useRef(false);
	const enterDown = useRef(false);
	const wanted = useRef(false);
	const later = useRef<ReturnType<typeof setTimeout>>(undefined);
	const give = useRef(focus);
	give.current = focus;
	const handOver = useRef(() => {
		if (!wanted.current || enterDown.current) return;
		wanted.current = false;
		give.current();
	});

	useEffect(() => {
		const down = (event: KeyboardEvent) => {
			if (event.key === "Enter") enterDown.current = true;
			if (!armed.current || !runs(event)) return;
			const onButton = event.target === button.current;
			if (!event.repeat) {
				// Ctrl+Shift+Enter only leads to the button
				if (!onButton && !event.shiftKey) armed.current = false;
			} else if (!onButton) {
				event.preventDefault();
				event.stopPropagation();
			}
		};
		const released = () => {
			enterDown.current = false;
			handOver.current();
		};
		const up = (event: KeyboardEvent) => {
			if (event.key === "Enter") released();
		};
		window.addEventListener("keydown", down, true);
		window.addEventListener("keyup", up, true);
		// a key let go elsewhere is not heard of
		window.addEventListener("blur", released);
		return () => {
			window.removeEventListener("keydown", down, true);
			window.removeEventListener("keyup", up, true);
			window.removeEventListener("blur", released);
			clearTimeout(later.current);
		};
	}, []);

	return {
		button,
		arm: () => {
			armed.current = true;
		},
		/** `byKey`: a moment later, once the key is up. */
		toTerminal: (byKey: boolean) => {
			clearTimeout(later.current);
			wanted.current = false;
			if (!byKey) return give.current();
			later.current = setTimeout(() => {
				wanted.current = true;
				handOver.current();
			}, SETTLE_MS);
		},
	};
}

/** `ready`: the button types it. */
type State = "ready" | FromNoteOutcome | "mirror" | "offline" | "ended";

export type FromNoteState = {
	/** What is shown below the terminal. */
	shown: { from: FromNote; state: State } | null;
	/** Types the line; `byKey`: the keyboard goes to the terminal a moment later, not at once. */
	put: (byKey: boolean) => void;
	/** Gives the terminal the keyboard. */
	focus: () => void;
	button: React.RefObject<HTMLButtonElement | null>;
	/** A press that began so soon after a put is the same press. */
	justPut: () => boolean;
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
	const last = useRef(0);
	const keys = useHeldKeys(terminal.focus);
	useEffect(() => {
		if (from) claimFromNote(sessionId);
	}, [from, sessionId]);
	const state: State = terminal.ended
		? "ended"
		: terminal.mirror
			? "mirror"
			: !terminal.interactive
				? "offline"
				: (from?.outcome ?? "ready");
	const justPut = () => Date.now() - last.current < SETTLE_MS;

	return {
		shown: from && { from, state },
		put: (byKey) => {
			if (!from || !terminal.interactive || justPut()) return;
			const now = Date.now();
			last.current = now;
			if (now - from.at > FROM_NOTE_MS) {
				setFromNoteOutcome(sessionId, "late");
				return;
			}
			keys.arm();
			terminal.paste(from.line);
			setFromNoteOutcome(sessionId, "put");
			keys.toTerminal(byKey);
		},
		focus: terminal.focus,
		button: keys.button,
		justPut,
		close: () => void takeFromNote(sessionId),
		typed: (bytes) => {
			if (from?.outcome === "put" && bytes.includes(13))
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
	const { button } = note;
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
	}, [offered, button]);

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
						if (event.key === "Escape") {
							event.preventDefault();
							event.stopPropagation();
							note.focus();
							return;
						}
						if (event.key !== "Enter") return;
						event.preventDefault();
						if (!event.repeat && !event.ctrlKey && !note.justPut())
							down.current = true;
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
