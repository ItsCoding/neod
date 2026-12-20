import type { DockerNetwork } from "@neo/shared";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Kv } from "@/components/ui/kv";

export function InspectNetworkDialog({
	network,
	onClose,
}: {
	network: DockerNetwork;
	onClose: () => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={network.name}
			subtitle="Network details"
			icon="network"
			size="sm"
			footer={
				<Button variant="primary" onClick={onClose}>
					Close
				</Button>
			}
		>
			<Kv
				compact
				items={[
					{ k: "Driver", value: network.driver },
					{ k: "Subnet", value: network.subnet ?? "none", mono: true },
					{ k: "Gateway", value: network.gateway ?? "none", mono: true },
					{
						k: "Internal",
						value: network.internal ? "yes, no outside access" : "no",
					},
					{ k: "Stack", value: network.stack ?? "none" },
					{ k: "Containers", value: String(network.containers) },
					{
						k: "Managed by",
						value: network.neoManaged
							? "neod"
							: network.system
								? "Docker"
								: "you",
					},
				]}
			/>
		</Dialog>
	);
}
