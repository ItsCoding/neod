import type { RegistryEntry } from "./app-registry";
import { openApp } from "./dock-model";
import { launchService } from "./open-service";
import type { AppDef } from "./registry";
import { openExternal, openServiceInTab } from "./service-tab";
import type { DesktopController } from "./store";

export type LaunchContext = {
	controller: DesktopController;
	/** The apps windows can belong to (`launchService` needs the `service` app). */
	apps: readonly AppDef[];
	/** Says why something did not open ("That is neo itself"). */
	notify: (message: string) => void;
};

/** Why a tab did not open: the server's own words (a refused ticket says what is missing, such as the gateway lock). */
export function tabProblem(error: unknown): string {
	return error instanceof Error && error.message
		? error.message
		: "neod could not open that app in a tab.";
}

/**
 * Starts an app: a window of the desktop for the built-in apps and the neo-routed addresses, a real browser tab for every
 * other address (spec 9.5, 9.6: nothing outside the zone is ever framed). A custom app was classified when it was saved;
 * `entry.open` was read again from its address when the registry was built, so a refusal that appeared since (neo's own
 * name, a panel origin) stops it here.
 */
export function launchEntry(entry: RegistryEntry, ctx: LaunchContext): void {
	const { open } = entry;
	switch (open.how) {
		case "builtin":
			openApp(ctx.controller, open.def);
			return;
		case "window":
			launchService(ctx.controller, ctx.apps, open.service);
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

/** "Open in new tab" (not for built-in apps): the address in a real tab, with a fresh ticket for a desktop-only app. */
export function openEntryInTab(entry: RegistryEntry, ctx: LaunchContext): void {
	const { open } = entry;
	if (open.how === "window" || open.how === "tab-service")
		void openServiceInTab(
			open.service,
			open.how === "tab-service" ? open.path : undefined,
		).catch((error) => ctx.notify(tabProblem(error)));
	else if (open.how === "tab") openExternal(open.url);
	else if (open.how === "refused") ctx.notify(open.reason);
}

/** Whether the entry has an address a tab can show. */
export const hasTab = (entry: RegistryEntry): boolean =>
	entry.open.how !== "builtin";
