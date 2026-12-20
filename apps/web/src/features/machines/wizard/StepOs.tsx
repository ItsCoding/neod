import type { HostCapacity, Preset } from "@neo/shared";
import type { IconName } from "@/components/icons";
import { Icon } from "@/components/icons";
import { RadioCards } from "@/components/ui/fields";
import {
	OS_DEFAULTS,
	type WizardState,
} from "@/features/machines/wizard/state";

const ORDER: Preset[] = ["linux", "windows11", "other"];
const ICON: Record<Preset, IconName> = {
	linux: "terminal",
	windows11: "monitor",
	other: "cd",
};

type Props = {
	state: WizardState;
	capacity: HostCapacity;
	onOsChange: (os: Preset) => void;
};

/** Step 2: the guest OS. Windows 11 is offered only when the host can run it (`capacity.presets`). */
export function StepOs({ state, capacity, onOsChange }: Props) {
	const presets = ORDER.filter((p) => capacity.presets.includes(p));
	const defaults = OS_DEFAULTS[state.os];
	const item = (on: boolean, title: string, desc: string) => (
		<div className={on ? "mch-def" : "mch-def is-off"}>
			<Icon name={on ? "check-circle" : "minus"} size="sm" />
			<div>
				<b>{title}</b>
				<span>{desc}</span>
			</div>
		</div>
	);
	return (
		<div className="stack-16">
			<RadioCards
				name="os"
				value={state.os}
				onValueChange={(value) => onOsChange(value as Preset)}
				options={presets.map((p) => ({
					value: p,
					title: OS_DEFAULTS[p].label,
					desc: OS_DEFAULTS[p].desc,
					icon: ICON[p],
				}))}
			/>
			<div>
				<span className="label">Smart defaults for {defaults.label}</span>
				<div className="mch-defaults mt8">
					{item(
						defaults.uefi,
						defaults.uefi ? "UEFI firmware" : "BIOS firmware",
						defaults.uefi
							? "Modern boot, required by Windows 11 and recent distros."
							: "Most compatible with older systems.",
					)}
					{item(
						defaults.tpm,
						"TPM 2.0",
						defaults.tpm
							? "Emulated with swtpm, needed by Windows 11."
							: "Not needed for this OS.",
					)}
					{item(
						defaults.virtio,
						"virtio drivers disc",
						defaults.virtio
							? "virtio-win is attached as a second CD so Windows setup can see the disk."
							: "Linux has virtio built in.",
					)}
					{item(
						true,
						"Guest agent channel",
						"Lets neod read the IP, shut down cleanly and freeze disks for backups.",
					)}
				</div>
			</div>
		</div>
	);
}
