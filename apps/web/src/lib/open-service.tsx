import { createContext, useContext, useMemo } from "react";
import { useGo } from "@/components/shell/nav";
import { useFeatures } from "@/lib/features";
import { useIsDesktop } from "@/lib/hooks";

/** Opens a gateway route in a desktop window, at `path` of the app when given (a safe next-path, default its start page). */
export type OpenService = (routeId: string, path?: string) => void;

/** The desktop shell provides the real opener (a window); the classic view has none. */
const OpenServiceContext = createContext<OpenService | null>(null);

export const OpenServiceProvider = OpenServiceContext.Provider;

/** The desktop shell's own opener, or null outside the Desktop view (no fallback to a page: callers choose a tab instead). */
export function useShellOpenService(): OpenService | null {
	return useContext(OpenServiceContext);
}

/**
 * "Open in desktop": in a desktop window it opens (or focuses) the service window; in the classic view it goes to
 * `/desktop?open=svc:<routeId>`, which the desktop resolves against its service list. Null when the desktop is not
 * available (feature off, or a phone-sized screen), so callers simply hide the entry point.
 */
export function useOpenService(): OpenService | null {
	const shell = useContext(OpenServiceContext);
	const go = useGo();
	const features = useFeatures();
	const wide = useIsDesktop();
	const available = Boolean(
		features?.includes("desktop") && features.includes("desktop.services"),
	);
	return useMemo(() => {
		if (shell) return shell;
		if (!available || !wide) return null;
		return (routeId) =>
			go(`/desktop?open=${encodeURIComponent(`svc:${routeId}`)}`);
	}, [shell, available, wide, go]);
}
