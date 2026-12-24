import { RouterProvider } from "@tanstack/react-router";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { GoOverrideContext } from "@/components/shell/nav";
import { useLeaveQuestion } from "@/features/native/leave-question";
import { appKeyOf } from "@/features/native/nav-model";
import { windowLoses } from "@/lib/window";
import { titleOf } from "@/pages";
import { useController, useOpenHref } from "./context";
import { linkClickTarget } from "./link-catcher";
import type { WinId } from "./types";
import { WindowAppFrame } from "./WindowAppFrame";
import { createWindowRouter } from "./window-router";

/**
 * The page of a window: its own memory-history router built from the page table (spec 2.1), with
 * - a navigation blocker that turns cross-app navigation into "open or focus another window" (`window-router.ts`),
 * - the re-key of the window from the settled location (a redirect reaches the blocker only as a REPLACE to the
 *   pre-redirect href, so the key cannot be known earlier),
 * - a link catcher for plain `<a href>` clicks nothing else handled (spec 2.3),
 * - `GoOverrideContext` reset to null, so `useGo` inside the window reaches the window's router and not the shell's.
 * `href` is the window's href in the store; the router starts there, and a later change that did not come from this
 * router (the launcher or a link in another window opened the same key at another page) navigates it.
 */
export function WindowRouterHost({ id, href }: { id: WinId; href: string }) {
	const controller = useController();
	const { store } = controller;
	const openHref = useOpenHref();
	const openRef = useRef(openHref);
	openRef.current = openHref;

	// Kept: the store may hold the address that was asked for (a link in another window) and has to hear where the window is.
	const { stay, question } = useLeaveQuestion(
		() => windowLoses(id),
		() => {
			const next = router.state.location.href;
			const key = appKeyOf(next, "desktop");
			if (key) store.dispatch({ type: "navigate", id, href: next, key });
		},
	);
	const [handle] = useState(() =>
		createWindowRouter(
			href,
			{
				open: (next) => openRef.current(next) !== null,
			},
			{ frame: WindowAppFrame, stay },
		),
	);
	const { router } = handle;

	useEffect(() => {
		handle.block();
		return () => handle.release();
	}, [handle]);

	// Window key, href and title follow the settled location.
	const defaultTitle = useRef(titleOf(href));
	useEffect(() => {
		const settle = () => {
			const next = router.state.location.href;
			const key = appKeyOf(next, "desktop");
			const win = store.getState().windows[id];
			if (!key || !win) return;
			if (win.href !== next || win.key !== key) {
				store.dispatch({ type: "navigate", id, href: next, key });
			}
			// Onto a key another window has, the other window wins and this one is gone.
			if (!store.getState().windows[id]) return;
			const title = titleOf(next);
			if (title && title !== defaultTitle.current) {
				defaultTitle.current = title;
				store.dispatch({ type: "setTitle", id, title });
			}
		};
		settle();
		return router.subscribe("onResolved", settle);
	}, [router, store, id]);

	// The store moved the window to another page of its key (an open of the same key with another href).
	useEffect(() => {
		if (href !== router.state.location.href) router.history.push(href);
	}, [href, router]);

	const onClick = (event: MouseEvent<HTMLDivElement>) => {
		const target = linkClickTarget(event, window.location.origin);
		if (target === null) return;
		event.preventDefault();
		router.history.push(target);
	};

	return (
		<GoOverrideContext.Provider value={null}>
			{/* Runs after the handlers of the links themselves: only clicks nobody handled are caught. */}
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: the click is on links inside; they have their own keyboard handling */}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: a transparent wrapper that only observes clicks */}
			<div className="wm-router" onClick={onClick}>
				<RouterProvider router={router} />
			</div>
			{question}
		</GoOverrideContext.Provider>
	);
}
