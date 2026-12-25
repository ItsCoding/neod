import { createContext, type ReactNode, useCallback, useContext } from "react";
import { followApproval } from "@/lib/approve-link";
import type { DesktopController } from "./store";
import type { WinId } from "./types";

const ControllerContext = createContext<DesktopController | null>(null);

export function DesktopProvider({
	controller,
	children,
}: {
	controller: DesktopController;
	children: ReactNode;
}) {
	return (
		<ControllerContext.Provider value={controller}>
			{children}
		</ControllerContext.Provider>
	);
}

export function useController(): DesktopController {
	const controller = useContext(ControllerContext);
	if (!controller) throw new Error("useController needs a <DesktopProvider>");
	return controller;
}

/** `wm.open(href)`: opens or focuses the window of a page. The desktop shell provides it; null outside it. */
export type OpenHref = (href: string) => WinId | null;

/** Without the desktop shell (a component test of the Dock alone) nothing can open. */
const OpenHrefContext = createContext<OpenHref>(() => null);

export const OpenHrefProvider = OpenHrefContext.Provider;

export function useOpenHref(): OpenHref {
	const open = useContext(OpenHrefContext);
	// the link of a waiting browser is no page: its popup comes forward
	return useCallback(
		(href: string) => (followApproval(href) ? null : open(href)),
		[open],
	);
}

/** The app's own icon (a same-origin picture) for the window of a gateway route (`svc`), or undefined. */
export type ServiceIconOf = (svc: string | null) => string | undefined;

const ServiceIconContext = createContext<ServiceIconOf>(() => undefined);

export const ServiceIconProvider = ServiceIconContext.Provider;

export function useServiceIcon(): ServiceIconOf {
	return useContext(ServiceIconContext);
}

/** What a window needs to be named: the fields of `Win` the title is made from. */
export type TitledWindow = {
	app: string;
	title: string;
	href: string | null;
	svc: string | null;
};

/**
 * How the shell names its windows (P-47): `title` is "App — Page" for the title bar, the Window menu, the Dock menu and the
 * palette; `appTitle` is the app's own name for a page app (a native screen's title is put after it), undefined for web apps.
 * The shell provides it; without one a window is named by its own title.
 */
export type WindowTitles = {
	title(win: TitledWindow): string;
	appTitle(win: TitledWindow): string | undefined;
};

const WindowTitlesContext = createContext<WindowTitles>({
	title: (win) => win.title,
	appTitle: () => undefined,
});

export const WindowTitlesProvider = WindowTitlesContext.Provider;

export function useWindowTitles(): WindowTitles {
	return useContext(WindowTitlesContext);
}

/** The controller when the component renders inside the desktop; null in the classic view (the Settings section runs in both). */
export function useOptionalController(): DesktopController | null {
	return useContext(ControllerContext);
}
