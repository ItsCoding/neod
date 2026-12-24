/**
 * Back, a link and a tab change the address of an app and take the screen away with what was typed on it. While the screen
 * holds unsaved work (`useKeepMounted`), the app's router asks first (`createWindowRouter`'s `stay`).
 */
import { type ReactNode, useCallback, useRef, useState } from "react";
import { DiscardDialog } from "@/features/files/dialogs";
import { coverUp } from "@/lib/signed-out";

/**
 * Two addresses that show the same screen, so that nothing on it goes away: only the query differs, or a drawer opens
 * over the auto-update list, or the Assistant moves into the chat it has just made for a new chat's first file.
 */
export function sameScreen(from: string, to: string): boolean {
	const read = (href: string) => new URL(href, "http://panel");
	const path = (href: string) =>
		read(href).pathname.replace(/^(\/maintenance\/auto-update)\/.*/, "$1");
	const [a, b] = [path(from), path(to)];
	// there the query says whose form is open (`?server=`, `?add=`): another one takes what was typed with it
	const form = (href: string) => {
		const query = read(href).searchParams;
		return `${query.get("server")} ${query.get("add")}`;
	};
	if (a === "/terminal/servers" && a === b) return form(from) === form(to);
	if (a === b) return true;
	return (
		/^\/assistant(\/new)?$/.test(a) &&
		/^\/assistant\/(?!new$|memory$|rules$|settings$)[^/]+$/.test(b)
	);
}

/**
 * The question of one app or window. `losing`: something on its screen would be lost with it. `stayed`: the owner kept the
 * screen, so whoever asked for the other address has to hear that it was not taken.
 */
export function useLeaveQuestion(
	losing: () => boolean,
	stayed: () => void,
): {
	stay: (from: string, to: string) => boolean | Promise<boolean>;
	question: ReactNode;
} {
	const [answer, setAnswer] = useState<((leave: boolean) => void) | null>(null);
	const open = useRef(false);
	const latest = useRef({ losing, stayed });
	latest.current = { losing, stayed };
	const stay = useCallback((from: string, to: string) => {
		if (sameScreen(from, to) || !latest.current.losing()) return false;
		// another navigation while the question is open waits for the next one
		if (open.current) return true;
		// The sign-in covers the screen: a question opened now would lie unseen under it and take the pointer from it.
		// Nothing is left until the owner is back and asks again.
		if (coverUp()) {
			latest.current.stayed();
			return true;
		}
		open.current = true;
		return new Promise<boolean>((resolve) => {
			setAnswer(() => (leave: boolean) => {
				open.current = false;
				setAnswer(null);
				if (!leave) latest.current.stayed();
				resolve(!leave);
			});
		});
	}, []);
	const question = answer ? (
		<DiscardDialog
			text="Unsaved text or a running upload on this screen is lost if you leave it."
			onKeep={() => answer(false)}
			onDiscard={() => answer(true)}
		/>
	) : null;
	return { stay, question };
}
