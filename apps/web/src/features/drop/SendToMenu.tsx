import type { DropDeviceView, DropItemView } from "@neo/shared";
import { Button } from "@/components/ui/button";
import { Menu, type MenuItem } from "@/components/ui/menu";
import { useToast } from "@/components/ui/toast";
import { useDevices, useItemActions, useMyDevice } from "./queries";

/**
 * "Send to": the other devices of the owner that have neo open. The one chosen gets a toast with Download or Copy at once; a
 * device that is not open sees the item in its history the next time.
 */
export function SendToMenu({
	item,
	label = "Send to",
}: {
	item: DropItemView;
	/** The words on the button. */
	label?: string;
}) {
	const toast = useToast();
	const me = useMyDevice();
	const devices = useDevices();
	const { sendTo } = useItemActions();
	const others: DropDeviceView[] = (devices.data ?? []).filter(
		(device) => device.id !== me.data?.id,
	);

	const items: MenuItem[] =
		others.length === 0
			? [
					{
						node: (
							<p className="drp-send-empty">
								Sign in to neod on your other device to send to it. Open{" "}
								<b>{window.location.host}</b> there.
							</p>
						),
					},
				]
			: others.map((device) => ({
					label: device.name,
					icon: "smartphone" as const,
					onSelect: () =>
						sendTo.mutate(
							{ deviceId: device.id, itemId: item.id },
							{
								onSuccess: () =>
									toast(`Sent to ${device.name}`, { kind: "success" }),
								onError: (error) =>
									toast.error(`Could not send to ${device.name}`, error),
							},
						),
				}));

	return (
		<Menu
			label={`Send ${item.name} to`}
			align="end"
			items={items}
			trigger={
				<Button size="sm" icon="share-2" aria-label={`${label}: ${item.name}`}>
					{label}
				</Button>
			}
		/>
	);
}
