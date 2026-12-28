import type {
	DiskBus,
	HostCapacity,
	MachinePlace,
	MachinePlaceView,
} from "@neo/shared";
import { Icon } from "@/components/icons";
import { Field, Select, Slider } from "@/components/ui/fields";
import { formatBytes, formatGiB } from "@/features/machines/format";
import { hasChoice, placeOptions, placeText } from "@/features/machines/places";
import type { WizardState } from "@/features/machines/wizard/state";
import { diskFits } from "@/features/machines/wizard/validate";

const BUS_OPTIONS: { value: DiskBus; label: string }[] = [
	{ value: "virtio", label: "VirtIO (recommended)" },
	{ value: "sata", label: "SATA" },
	// No NVMe: the server refuses it (the schema still names it).
];

type Props = {
	state: WizardState;
	/** The room of the chosen place is in its `pool`. */
	capacity: HostCapacity;
	/** The places of this server; left out for a machine that is made on another box. */
	places?: MachinePlaceView[];
	/** The box is chosen after this step. */
	boxLater?: boolean;
	onChange: (patch: Partial<WizardState>) => void;
};

/** Step 4: the size of the machine's first disk, and where it lies when the server has a data disk. */
export function StepDisk({
	state,
	capacity,
	places,
	boxLater,
	onChange,
}: Props) {
	const choice = places !== undefined && hasChoice(places);
	const storage =
		choice && state.place !== "system"
			? placeText(state.place, places)
			: "Machine storage (neo-vms)";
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
					? `${storage} has ${formatBytes(free)} free. A thin disk only uses what the guest writes.`
					: `Not enough space: ${formatGiB(state.diskGiB)} requested, ${formatBytes(free)} free on ${state.place === "system" ? "the machine storage (neo-vms)" : storage}.`}
			</div>
			{choice ? (
				<Field
					label="Place"
					htmlFor="wizard-place"
					help={
						boxLater
							? "For a machine on this server. On another box the disk goes to the machine storage there."
							: undefined
					}
				>
					<Select
						id="wizard-place"
						value={state.place}
						onChange={(event) =>
							onChange({ place: event.target.value as MachinePlace })
						}
						options={placeOptions(places)}
					/>
				</Field>
			) : null}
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
