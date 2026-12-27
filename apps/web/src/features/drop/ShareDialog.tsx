import type { DropItemView } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { Choices, DeviceList, offReasons } from "./Choices";
import { type Choice, choose, share, type Who } from "./draft";
import { useDropSettings } from "./queries";

/** "Share" on a row: the same question as after putting something in. */
export function ShareDialog({
	item,
	onClose,
}: {
	item: DropItemView;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const confirmed = useRetryAfterConfirm();
	const toast = useToast();
	const settings = useDropSettings();
	const [picked, setPicked] = useState<Who>();
	const askId = useId();

	const take = (to: Choice) => {
		share(item);
		choose(to, {
			queryClient,
			confirmed,
			failed: (message) => toast(message, { kind: "error", duration: 10_000 }),
		});
		onClose();
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Who is it for?"
			subtitle={item.name}
			icon="share-2"
			size="sm"
			phone="sheet"
		>
			<span id={askId} className="sr-only">
				Who is it for?
			</span>
			{picked === "device" ? (
				<DeviceList onChoose={take} />
			) : (
				<Choices
					stacked
					labelledBy={askId}
					off={offReasons({
						publicAddress: !(
							settings.data !== undefined && !settings.data.publicHostname
						),
						text: item.kind === "text",
						fromGuest: item.origin.by === "guest",
					})}
					onPick={(who) => {
						if (who === "device") setPicked("device");
						else take({ who });
					}}
				/>
			)}
		</Dialog>
	);
}
