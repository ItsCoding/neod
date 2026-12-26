/**
 * The Terminal's keyboard commands (card 14, 3.6). The desktop matches the keys and asks the focused Terminal window; the
 * parts of that window that can do something register here.
 */
import { useEffect, useRef } from "react";

export type TerminalCommand =
	| "new"
	| "picker"
	| "next"
	| "previous"
	| "move-right"
	| "move-left"
	| "undock"
	| "close";

export type TerminalCommands = Partial<Record<TerminalCommand, () => void>>;

/** By window name (`main` or its instance). */
const registered = new Map<string, Set<{ current: TerminalCommands }>>();

const find = (window: string, command: TerminalCommand) => {
	for (const entry of registered.get(window) ?? []) {
		const run = entry.current[command];
		if (run) return run;
	}
	return undefined;
};

/** False: nothing in that window does this now, so the key is not taken. */
export const hasTerminalCommand = (
	window: string,
	command: TerminalCommand,
): boolean => find(window, command) !== undefined;

export function runTerminalCommand(
	window: string,
	command: TerminalCommand,
): void {
	find(window, command)?.();
}

/** Offers `commands` for the window `window` while the caller is on screen; the latest ones are what runs. */
export function useTerminalCommands(
	window: string,
	commands: TerminalCommands,
): void {
	const latest = useRef(commands);
	latest.current = commands;
	useEffect(() => {
		let set = registered.get(window);
		if (!set) {
			set = new Set();
			registered.set(window, set);
		}
		set.add(latest);
		return () => {
			set.delete(latest);
			if (set.size === 0) registered.delete(window);
		};
	}, [window]);
}
