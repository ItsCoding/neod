import type { DropEvent } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useToast } from "@/components/ui/toast";
import { useRetryWhenAllowed } from "@/lib/allowed-more";
import { neoCode } from "@/lib/errors";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import {
	refreshDevices,
	refreshHistory,
	refreshLinks,
	useMyDevice,
} from "./queries";
import { ShareConfirm } from "./ShareConfirm";
import { useShareIntake } from "./share-intake";

/** How often the links and rooms are read again for items that come and go. */
const COUNT_EVERY_MS = 2000;

/**
 * Listens to `drop.watch` for the whole panel (mounted in the shell, like the terminal's takeover toast). Every event refreshes the
 * Drop queries; "Send to" shows "<device> sent you <name>" with Download, or Copy for a text. Renders only the card that asks about a share. Opening it also
 * registers this browser as a device, so the others can send to it.
 */
export function DropListener() {
	const toast = useToast();
	const queryClient = useQueryClient();
	useMyDevice();
	const intake = useShareIntake();
	const latest = useRef({ toast, queryClient });
	latest.current = { toast, queryClient };
	const [allowed, refused] = useRetryWhenAllowed();

	// biome-ignore lint/correctness/useExhaustiveDependencies: `allowed` is the trigger of a new subscription
	useEffect(() => {
		// A guest who sends 300 pictures is 300 events: the links and rooms that count them are read at most every two seconds.
		let counted = 0;
		let later: ReturnType<typeof setTimeout> | undefined;
		const count = () => {
			if (later) return;
			const run = () => {
				later = undefined;
				counted = Date.now();
				refreshLinks(latest.current.queryClient);
			};
			const wait = counted + COUNT_EVERY_MS - Date.now();
			if (wait <= 0) run();
			else later = setTimeout(run, wait);
		};
		const onEvent = (event: DropEvent) => {
			const { toast, queryClient } = latest.current;
			// Only what the event changes: the registration of this device and the settings are not read again.
			if (event.type === "devices") refreshDevices(queryClient);
			else if (event.type === "links") refreshLinks(queryClient);
			else refreshHistory(queryClient);
			// Links and rooms count what came through them.
			if (event.type === "item.added" || event.type === "item.removed") count();
			if (event.type !== "sendTo") return;
			const { item, from } = event;
			// This device's receipt. Without it (offline by now) the send is handed over again the next time.
			trpcClient.drop.arrived.mutate({ itemId: item.id }).catch(() => {});
			toast(`${from.name} sent you ${item.name}`, {
				kind: "info",
				sub: "Drop",
				duration: 12_000,
				action:
					item.kind === "text"
						? {
								label: "Copy",
								onClick: () => void copyText(item.text ?? ""),
							}
						: {
								label: "Download",
								onClick: () => {
									const a = document.createElement("a");
									a.href = `/api/drop/item/${encodeURIComponent(item.id)}/${item.kind === "folder" ? "zip" : "content"}`;
									a.download = "";
									document.body.append(a);
									a.click();
									a.remove();
								},
							},
			});
		};
		const subscription = trpcClient.drop.watch.subscribe(undefined, {
			onData: onEvent,
			onError: (error) => {
				if (neoCode(error) === "FORBIDDEN") refused();
			},
		});
		return () => {
			clearTimeout(later);
			subscription.unsubscribe();
		};
	}, [allowed, refused]);
	return intake.pending ? (
		<ShareConfirm
			share={intake.pending}
			busy={intake.busy}
			onKeep={() => void intake.keep()}
			onDiscard={() => void intake.discard()}
		/>
	) : null;
}
