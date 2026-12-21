import type { BoxView } from "@neo/shared";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";

export type PowerAction = "reboot" | "shutdown";

/**
 * Asks before a box is rebooted or switched off (critical: the password is confirmed). Both stop what runs on it; a reboot brings
 * it back by itself, a switch-off needs a wake signal or its power button.
 */
export function BoxPowerDialog({
	box,
	action,
	onClose,
}: {
	box: BoxView;
	action: PowerAction;
	onClose: () => void;
}) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const reboot = action === "reboot";
	return (
		<ConfirmDialog
			open
			danger={!reboot}
			title={reboot ? `Reboot ${box.name}?` : `Shut down ${box.name}?`}
			message={
				reboot
					? `Everything running on ${box.name} stops and starts again after the reboot. It is back in a few minutes.`
					: `Everything running on ${box.name} stops with it. It stays in the lists, greyed out. You can switch it on again from here with a wake signal, if its network card allows that. Otherwise press its power button.`
			}
			confirmLabel={reboot ? `Reboot ${box.name}` : `Shut down ${box.name}`}
			onConfirm={async () => {
				await retryAfterConfirm(() =>
					reboot
						? trpcClient.boxes.reboot.mutate({ id: box.id })
						: trpcClient.boxes.shutdown.mutate({ id: box.id }),
				);
				toast(
					reboot
						? `${box.name} is rebooting. It is back in a few minutes.`
						: `${box.name} is shutting down.`,
					{ kind: "info" },
				);
			}}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		/>
	);
}
