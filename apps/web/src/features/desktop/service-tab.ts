import { isSafeNextPath, type ServiceApp } from "@neo/shared";
import { currentDevice } from "@/features/terminal/device";
import { trpcClient } from "@/lib/trpc";

/** `noopener,noreferrer`: the new tab gets no handle on the panel and no referrer (spec 9.6 for every tab we open). */
export function openExternal(url: string): void {
	window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * A fresh, one-time ticket URL for a desktop-only app (or the plain address of an open one), checked to be the app's own
 * exact origin before anything uses it: whatever the server sends, a frame or tab never goes elsewhere.
 */
export async function serviceUrl(
	service: Pick<ServiceApp, "routeId" | "auth" | "origin"> & {
		ownerKind?: ServiceApp["owner"]["kind"];
	},
	path: string,
): Promise<string> {
	if (!isSafeNextPath(path)) throw new Error("That path cannot be opened.");
	if (service.auth === "none") return `${service.origin}${path}`;
	const result = await trpcClient.desktop.services.open.mutate({
		routeId: service.routeId,
		next: path,
		// VS Code is a shell: the server gives its ticket to the device that controls a terminal session on that machine.
		...(service.ownerKind === "vscode" ? { device: currentDevice().id } : {}),
	});
	let url: URL;
	try {
		url = new URL(result.url);
	} catch {
		throw new Error("neod got an unexpected address for this app.");
	}
	if (
		url.origin !== service.origin ||
		url.pathname !== "/.well-known/neo-desktop/enter"
	)
		throw new Error("neod got an unexpected address for this app.");
	return url.href;
}

/** "Open in new tab": a real browser tab with its own fresh ticket for a desktop-only app. */
export async function openServiceInTab(
	service: ServiceApp,
	path = "/",
): Promise<void> {
	openExternal(
		await serviceUrl({ ...service, ownerKind: service.owner.kind }, path),
	);
}
