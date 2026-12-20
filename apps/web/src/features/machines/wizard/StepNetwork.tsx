import type { HostCapacity } from "@neo/shared";
import { Icon } from "@/components/icons";
import { Field, Input, RadioCards } from "@/components/ui/fields";
import type { WizardState } from "@/features/machines/wizard/state";
import { macError } from "@/features/machines/wizard/validate";

type Props = {
	state: WizardState;
	capacity: HostCapacity;
	onChange: (patch: Partial<WizardState>) => void;
};

/** Step 5: the network. Bridged LAN (`br0`) only when the host has it, NAT only when `natAvailable`. */
export function StepNetwork({ state, capacity, onChange }: Props) {
	const bridged = capacity.bridges.includes("br0");
	const options = [
		...(bridged
			? [
					{
						value: "bridge",
						title: "Bridged LAN (br0)",
						desc: "Gets an address from your router, reachable from every device on the LAN. Default.",
						icon: "network" as const,
					},
				]
			: []),
		...(capacity.natAvailable
			? [
					{
						value: "nat",
						title: "NAT (virbr0)",
						desc: "Private 192.168.122.x network. Outbound only, nothing on your LAN can reach it.",
						icon: "shield" as const,
					},
				]
			: []),
	];
	const error = macError(state.mac);
	return (
		<div className="stack-16">
			{!bridged ? (
				<div className="mch-note">
					<Icon name="info" size="sm" />
					<p>
						Bridged LAN (br0) is not set up on this host, so the machine uses
						NAT. Bridging needs the br0 bridge on the LAN NIC.
					</p>
				</div>
			) : null}
			<RadioCards
				name="network"
				value={state.network}
				onValueChange={(value) =>
					onChange({ network: value as "bridge" | "nat" })
				}
				options={options}
			/>
			<Field
				label="MAC address"
				htmlFor="wiz-mac"
				optional
				error={error ?? undefined}
				help="Leave empty for a generated address. Set one to match a DHCP reservation."
			>
				<Input
					id="wiz-mac"
					name="mac"
					mono
					value={state.mac}
					placeholder="generated"
					invalid={Boolean(error)}
					onChange={(event) => onChange({ mac: event.target.value })}
				/>
			</Field>
		</div>
	);
}
