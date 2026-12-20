import type { ServiceApp } from "@neo/shared";
import { type AppDef, findApp } from "./registry";
import type { DesktopController } from "./store";
import type { WinId } from "./types";

/** `?open=svc:<routeId>` and the like: a route id is 12 lower-case letters and digits. */
export const SERVICE_REF = /^svc:([a-z0-9]{12})$/;

/** The route id of a `svc:<routeId>` deep link, or null for anything else. */
export function serviceRefOf(value: string): string | null {
	return SERVICE_REF.exec(value)?.[1] ?? null;
}

/** The window key of a service: one window per route. */
export const serviceKey = (routeId: string) => `svc:${routeId}`;

/**
 * Starts a service app (spec 5.7, FA): every internal app gets a window, because the gateway lets the panel frame all of
 * them whatever the app's own headers say (the window's chrome always offers "Open in new tab"). Returns the window id, or
 * null when the app is not available.
 */
export function launchService(
	controller: DesktopController,
	apps: readonly AppDef[],
	service: ServiceApp,
): WinId | null {
	const app = findApp(apps, "service");
	if (!app) return null;
	return controller.open({
		app: app.id,
		key: serviceKey(service.routeId),
		svc: service.routeId,
		title: service.title,
		single: true,
		size: app.defaultSize,
		min: app.minSize,
	});
}
