import type { BoxView } from "@neo/shared";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";

/**
 * Asks before the terminal of a box is switched on or off (critical: the password is confirmed). Off ends the terminals that are
 * open to that box and puts the key away on the box; the box stays connected for everything else.
 */
export function BoxTerminalDialog({
	box,
	enable,
	onClose,
}: {
	box: BoxView;
	enable: boolean;
	onClose: () => void;
}) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	return (
		<ConfirmDialog
			open
			danger={false}
			title={
				enable
					? `Switch on the terminal of ${box.name}?`
					: `Switch off the terminal of ${box.name}?`
			}
			message={
				enable
					? `The terminal can open a shell on ${box.name} again, as the account that was set up there. ${box.name} has to answer for this, because it puts a key back on the box.`
					: `Open terminals to ${box.name} close now and no new one can be opened. The sessions stay on ${box.name} and come back when you switch it on again. Machines, apps and updates are not affected.`
			}
			confirmLabel={
				enable ? "Switch on the terminal" : "Switch off the terminal"
			}
			onConfirm={async () => {
				const result = await retryAfterConfirm(() =>
					trpcClient.boxes.setTerminal.mutate({ id: box.id, enabled: enable }),
				);
				toast(
					enable
						? `The terminal of ${box.name} is on.`
						: result?.applied === false
							? `The terminal of ${box.name} is off here. ${box.name} puts its key away as soon as it is back.`
							: `The terminal of ${box.name} is off.`,
					{ kind: "info" },
				);
			}}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		/>
	);
}
