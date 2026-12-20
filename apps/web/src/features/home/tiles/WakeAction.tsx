import type { LanDevice } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import {
	useCanChange,
	useWake,
	useWakeState,
} from "@/features/network/queries";
import { WakeButton, wakeText } from "@/features/network/WakeButton";

/**
 * Wake for a device that is off, on a tile. The Network app sends the packet at once; on the Overview a tile is easy to hit by
 * accident, so this asks first ("Wake Gaming PC?") and then follows the answer exactly as the app does (`useWake`, `wakeText`).
 * A neo machine gets the app's own Start button.
 */
export function WakeAction({ device }: { device: LanDevice }) {
	if (device.vm) return <WakeButton device={device} />;
	return <WakeConfirmed device={device} />;
}

function WakeConfirmed({ device }: { device: LanDevice }) {
	const wake = useWake();
	const state = useWakeState(device.mac);
	const toast = useToast();
	const canChange = useCanChange();
	const [asking, setAsking] = useState(false);
	const progress = state.data ? wakeText(state.data, device.online) : null;
	const waiting = state.data?.state === "waiting";
	if (device.online && progress === null) return null;
	return (
		<span className="hm-wake">
			{device.online || waiting ? null : (
				<Button
					size="sm"
					variant="secondary"
					icon="power"
					disabled={!canChange}
					aria-label={`Wake ${device.displayName}`}
					onClick={() => setAsking(true)}
				>
					Wake
				</Button>
			)}
			{progress ? (
				<span className="hm-wake-state dim" role="status">
					{waiting ? <Icon name="loader" size="sm" spin /> : null}
					{progress}
				</span>
			) : null}
			<ConfirmDialog
				open={asking}
				onOpenChange={setAsking}
				title={`Wake ${device.displayName}?`}
				message="neod sends a Wake-on-LAN packet to it and waits for it to answer."
				confirmLabel="Wake"
				onConfirm={() => {
					setAsking(false);
					wake.mutate(device.mac, {
						onSuccess: (result) => {
							if (result.status === "alreadyOnline")
								toast(`${device.displayName} is already online`, {
									kind: "info",
								});
						},
						onError: (error) =>
							toast.error(`Could not wake ${device.displayName}`, error),
					});
				}}
			/>
		</span>
	);
}
