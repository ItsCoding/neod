/** The search of the start screen (card 14, 3.5): it filters everything below it by name, machine and command. Pure. */
import type { QuickStart, TerminalSession, TerminalTarget } from "@neo/shared";

const has = (query: string, texts: (string | null | undefined)[]) =>
	query === "" || texts.some((t) => t?.toLowerCase().includes(query) === true);

export const searchOf = (typed: string) => typed.trim().toLowerCase();

export const targetMatches = (query: string, target: TerminalTarget) =>
	has(query, [target.label, target.stack]);

export const sessionMatches = (
	query: string,
	session: TerminalSession,
	/** What it is called on screen. */
	title: string,
	machine: string,
) =>
	has(query, [title, session.name, machine, session.paneCommand, session.cwd]);

export const quickStartMatches = (
	query: string,
	quick: QuickStart,
	machine: string,
) => has(query, [quick.name, machine, quick.command, quick.cwd]);
