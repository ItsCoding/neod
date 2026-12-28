import { RouterProvider } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { createWindowRouter } from "@/features/desktop/window-router";
import { useLeaveQuestion } from "@/features/native/leave-question";

/**
 * The router of an app around one screen, with the leave question as if the screen always held unsaved work: whatever asks
 * here would ask with a changed form. `page` takes the place of every page; `onRouter` hands out the router.
 */
export function AskingRouter({
	at,
	page,
	onRouter,
}: {
	at: string;
	page: ReactNode;
	onRouter?(href: () => string, go: (to: string) => void): void;
}) {
	const { stay, question } = useLeaveQuestion(
		() => true,
		() => {},
	);
	const [handle] = useState(() =>
		createWindowRouter(
			at,
			{ open: () => true },
			{ stay, frame: () => <>{page}</> },
		),
	);
	onRouter?.(
		() => handle.router.state.location.href,
		(to) => {
			handle.router.history.push(to);
		},
	);
	return (
		<>
			<RouterProvider router={handle.router} />
			{question}
		</>
	);
}
