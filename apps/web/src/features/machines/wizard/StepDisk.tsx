import type { DiskBus, HostCapacity } from "@neo/shared";
import { Icon } from "@/components/icons";
import { Field, Select, Slider } from "@/components/ui/fields";
import { formatBytes, formatGiB } from "@/features/machines/format";
import type { WizardState } from "@/features/machines/wizard/state";
import { diskFits } from "@/features/machines/wizard/validate";

const BUS_OPTIONS: { value: DiskBus; label: string }[] = [
	{ value: "virtio", label: "VirtIO (recommended)" },
	{ value: "sata", label: "SATA" },
	// No NVMe: the server refuses it (the schema still names it).
];

type Props = {
	state: WizardState;
	capacity: HostCapacity;
	onChange: (patch: Partial<WizardState>) => void;
};

/** Step 4: the system disk. The pool is the single `neo-vms` pool; the free space comes from `capacity.pool`. */
export function StepDisk({ state, capacity, onChange }: Props) {
	const free = capacity.pool.availableBytes;
	const fits = diskFits(state.diskGiB, capacity);
	return (
		<div className="stack-16">
			<Field label="Disk size">
				<Slider
					label="Disk size"
					name="disk"
					min={5}
					max={500}
					step={5}
					value={state.diskGiB}
					format={formatGiB}
					onValueChange={(diskGiB) => onChange({ diskGiB })}
				/>
			</Field>
			<div className={fits ? "msg msg-ok" : "msg msg-err"}>
				<Icon name={fits ? "check-circle" : "alert-circle"} size="sm" />
				{fits
					? `Machine storage (neo-vms) has ${formatBytes(free)} free. A thin disk only uses what the guest writes.`
					: `Not enough space: ${formatGiB(state.diskGiB)} requested, ${formatBytes(free)} free in machine storage (neo-vms).`}
			</div>
			<div className="form-grid">
				<Field label="Disk bus">
					<Select
						name="bus"
						value={state.diskBus}
						onChange={(event) =>
							onChange({ diskBus: event.target.value as DiskBus })
						}
						options={BUS_OPTIONS}
					/>
				</Field>
			</div>
			<div className="mch-note">
				<Icon name="layers" size="sm" />
				<p>
					<b>Thin provisioned qcow2.</b> The {formatGiB(state.diskGiB)} file
					starts at a few hundred KB and grows as the guest writes. Disks can be
					expanded later from the Hardware tab, and exported to VHDX or VMDK if
					you ever move to Hyper-V.
				</p>
			</div>
		</div>
	);
}
