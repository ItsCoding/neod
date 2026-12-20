import type { TerminalEvent } from "@neo/shared";
import { useEffect, useMemo } from "react";
import { useGo } from "@/components/shell/nav";
import { useToast } from "@/components/ui/toast";
import { trpcClient } from "@/lib/trpc";
import { currentDevice } from "./device";

/**
 * Listens to `terminal.events` and shows "Continue ...?" when another device pushes a session to this one.
 * Renders nothing; mounted on the terminal pages.
 */
export function TakeoverToast() {
	const toast = useToast();
	const go = useGo();
	const deviceId = useMemo(() => currentDevice().id, []);
	useEffect(() => {
		const subscription = trpcClient.terminal.events.subscribe(undefined, {
			onData: (event: TerminalEvent) => {
				if (event.toDeviceId !== deviceId) return;
				toast(`Continue “${event.title}”?`, {
					kind: "info",
					sub: `Push from ${event.from.label} · Terminal`,
					duration: 9000,
					action: {
						label: "Open",
						onClick: () => go(`/terminal/${event.sessionId}`),
					},
				});
			},
		});
		return () => subscription.unsubscribe();
	}, [deviceId, go, toast]);
	return null;
}
