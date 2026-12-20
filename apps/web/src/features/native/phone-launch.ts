import type { AppRef } from "@neo/shared";
import type { RegistryEntry } from "@/features/desktop/app-registry";
import { tabProblem } from "@/features/desktop/launch-entry";
import { openExternal, openServiceInTab } from "@/features/desktop/service-tab";
import type { AppId } from "./app-host";

/**
 * What starting an app does on the phone. The same entries as the desktop's `launchEntry`, but a gateway route is a full-screen
 * app of its own (spec 6) where the desktop opens a window; links and apps the owner keeps in a browser tab still open a real
 * tab (nothing outside the zone is ever framed).
 */
export function launchOnPhone(
	entry: RegistryEntry,
	ctx: { openApp(app: AppId): void; notify(message: string): void },
): void {
	const { open } = entry;
	switch (open.how) {
		case "builtin":
			ctx.openApp(open.def.id as AppId);
			return;
		case "window":
			ctx.openApp(`svc:${open.service.routeId}`);
			return;
		case "tab-service":
			void openServiceInTab(open.service, open.path).catch((error) =>
				ctx.notify(tabProblem(error)),
			);
			return;
		case "tab":
			openExternal(open.url);
			return;
		case "refused":
			ctx.notify(open.reason);
			return;
	}
}

/** The ref an app is known by in the dock and the recents (`builtin:<id>`, `svc:<routeId>`). */
export const refOfPhoneApp = (app: AppId): AppRef =>
	(app.startsWith("svc:") ? app : `builtin:${app}`) as AppRef;
