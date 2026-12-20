import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { trpcClient } from "@/lib/trpc";
import { servicesKey, useServiceByRoute } from "./queries";

/**
 * "Refresh icon": the server forgets the app's cached icon and looks for it again at the app's own address. The
 * services list is read again at once (it keeps polling while a route has no answer, so the new icon appears by itself).
 * One call per route every 30 seconds; the server's "try again in N seconds" is shown as it is.
 */
export function useRefreshIcon(): (routeId: string) => Promise<boolean> {
	const queryClient = useQueryClient();
	const toast = useToast();
	return useCallback(
		async (routeId: string) => {
			try {
				await trpcClient.desktop.services.refreshIcon.mutate({ routeId });
				toast("Looking for the icon again", {
					kind: "info",
					sub: "It appears here in a few seconds",
				});
				await queryClient.invalidateQueries({ queryKey: servicesKey });
				return true;
			} catch (cause) {
				toast(
					cause instanceof Error && cause.message
						? cause.message
						: "The icon could not be refreshed.",
					{ kind: "error" },
				);
				return false;
			}
		},
		[queryClient, toast],
	);
}

/** The button of the Publishing lists: absent where the desktop services are off or the route is not a desktop app. */
export function RefreshIconButton({
	routeId,
	size = "sm",
}: {
	/** The route (one name) whose icon is looked for again. */
	routeId: string;
	size?: "sm" | "lg";
}) {
	const service = useServiceByRoute(routeId);
	const refresh = useRefreshIcon();
	const [busy, setBusy] = useState(false);
	if (!service) return null;
	return (
		<Button
			size={size}
			icon="refresh"
			loading={busy}
			onClick={() => {
				setBusy(true);
				void refresh(routeId).finally(() => setBusy(false));
			}}
		>
			Refresh icon
		</Button>
	);
}
