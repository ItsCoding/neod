import type {
	DiskBus,
	MachineDetail,
	MachinePlace,
	MachinePlaceView,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Select, Slider } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { detailKey, messageOf } from "@/features/machines/detail/queries";
import { formatGiB } from "@/features/machines/format";
import { hasChoice, placeOptions } from "@/features/machines/places";
import { refreshCapacity } from "@/features/machines/queries";
import { trpcClient } from "@/lib/trpc";

const BUS_OPTIONS: { value: DiskBus; label: string }[] = [
	{ value: "virtio", label: "VirtIO (fastest)" },
	{ value: "sata", label: "SATA" },
	// No NVMe: the server refuses it (the schema still names it).
];

/** Adds an empty thin disk (`machines.disks.add`); the guest sees a new, unformatted device. */
export function AddDiskDialog({
	machine,
	places,
	onClose,
}: {
	machine: MachineDetail;
	/** The places of this server; the choice is shown when there is a data disk. */
	places?: MachinePlaceView[];
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [sizeGiB, setSizeGiB] = useState(50);
	const [bus, setBus] = useState<DiskBus>("virtio");
	const [place, setPlace] = useState<MachinePlace>("system");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function add() {
		setBusy(true);
		setError(null);
		try {
			const { target } = await trpcClient.machines.disks.add.mutate({
				name: machine.name,
				sizeGiB,
				bus,
				...(place === "system" ? {} : { place }),
				opId: crypto.randomUUID(),
			});
			void refreshCapacity(queryClient);
			await queryClient.invalidateQueries({
				queryKey: detailKey(machine.name),
			});
			toast(`Disk ${target} attached`, { kind: "success" });
			onClose();
		} catch (failure) {
			setError(messageOf(failure));
			setBusy(false);
		}
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Add disk"
			subtitle={`${machine.name} · a new device`}
			icon="plus"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button variant="primary" loading={busy} onClick={() => void add()}>
						Add disk
					</Button>
				</>
			}
		>
			<div className="stack-16">
				{error ? <Banner kind="error">{error}</Banner> : null}
				<Field
					label="Size"
					help="Thin provisioned qcow2: only the data you write uses space on the pool."
				>
					<Slider
						label="Disk size"
						min={5}
						max={500}
						step={5}
						value={sizeGiB}
						format={formatGiB}
						onValueChange={setSizeGiB}
					/>
				</Field>
				{places && hasChoice(places) ? (
					<Field label="Place" htmlFor="add-disk-place">
						<Select
							id="add-disk-place"
							value={place}
							onChange={(event) => setPlace(event.target.value as MachinePlace)}
							options={placeOptions(places)}
						/>
					</Field>
				) : null}
				<Field label="Bus" htmlFor="add-disk-bus">
					<Select
						id="add-disk-bus"
						value={bus}
						onChange={(event) => setBus(event.target.value as DiskBus)}
						options={BUS_OPTIONS}
					/>
				</Field>
				<Banner kind="info">
					The disk appears in the guest as an empty device. Partition, format
					and mount it there (for example with fdisk and mkfs.ext4).
				</Banner>
			</div>
		</Dialog>
	);
}
