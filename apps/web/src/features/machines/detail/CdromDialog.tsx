import type { Cdrom, ImageRef, MachineDetail } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Select } from "@/components/ui/fields";
import { detailKey, messageOf } from "@/features/machines/detail/queries";
import { boxOfImage, isWhole } from "@/features/machines/library/image-boxes";
import { useIsoList, useUnreadLibraries } from "@/features/machines/queries";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { trpcClient } from "@/lib/trpc";

const EJECT = "";
const keyOf = (image: ImageRef) => `${image.pool}/${image.volume}`;

/** Puts a library image into the drive, or ejects it (`machines.cdrom.set`). */
export function CdromDialog({
	machine,
	cdrom,
	onClose,
}: {
	machine: MachineDetail;
	cdrom: Cdrom;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const isos = useIsoList();
	const [value, setValue] = useState(cdrom.image ? keyOf(cdrom.image) : EJECT);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const boxes = useMachineBoxes();
	const unread = useUnreadLibraries(
		machine.box === "local" ? [] : [machine.box],
	);
	// the drive reads from the library of the machine's own box, and only whole files; a disk image is no disc
	const others = (isos.data ?? [])
		.filter(
			(i) =>
				boxOfImage(i) === machine.box && isWhole(i) && i.kind !== "disk-image",
		)
		.map((i): ImageRef => ({ pool: i.pool, volume: i.name }));
	// what is in the drive stays a choice whatever it is, or it would look ejected
	const now = cdrom.image;
	const images =
		now && !others.some((i) => keyOf(i) === keyOf(now))
			? [now, ...others]
			: others;

	async function save() {
		if (now && value === keyOf(now)) {
			onClose();
			return;
		}
		setBusy(true);
		setError(null);
		const chosen = images.find((i) => keyOf(i) === value);
		try {
			await trpcClient.machines.cdrom.set.mutate({
				name: machine.name,
				target: cdrom.target,
				image: chosen ?? null,
				opId: crypto.randomUUID(),
			});
			await queryClient.invalidateQueries({
				queryKey: detailKey(machine.name),
			});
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
			title="CD / DVD"
			subtitle={`${machine.name} · ${cdrom.target}`}
			icon="cd"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button variant="primary" loading={busy} onClick={() => void save()}>
						{value === EJECT ? "Eject" : "Insert"}
					</Button>
				</>
			}
		>
			<div className="stack-16">
				{error ? <Banner kind="error">{error}</Banner> : null}
				{unread.has(machine.box) ? (
					<Banner kind="info">
						The library of{" "}
						{boxes.byId.get(machine.box)?.name ?? "the other box"} could not be
						read.
					</Banner>
				) : null}
				<Field
					label="Image"
					htmlFor="cdrom-image"
					help="Images come from the disk image library. The guest sees the disc change right away."
				>
					<Select
						id="cdrom-image"
						value={value}
						onChange={(event) => setValue(event.target.value)}
						options={[
							{ value: EJECT, label: "Eject (empty drive)" },
							...images.map((i) => ({
								value: keyOf(i),
								label: i.volume,
							})),
						]}
					/>
				</Field>
			</div>
		</Dialog>
	);
}
