import type { Cdrom, MachineDetail } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Select } from "@/components/ui/fields";
import { detailKey, messageOf } from "@/features/machines/detail/queries";
import { useIsoList } from "@/features/machines/queries";
import { trpcClient } from "@/lib/trpc";

const EJECT = "";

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
	const [value, setValue] = useState(cdrom.image?.volume ?? EJECT);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function save() {
		setBusy(true);
		setError(null);
		const chosen = (isos.data ?? []).find((i) => i.name === value);
		try {
			await trpcClient.machines.cdrom.set.mutate({
				name: machine.name,
				target: cdrom.target,
				image: chosen ? { pool: chosen.pool, volume: chosen.name } : null,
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
				<Field
					label="Image"
					htmlFor="cdrom-image"
					help="Images come from the ISO library. The guest sees the disc change right away."
				>
					<Select
						id="cdrom-image"
						value={value}
						onChange={(event) => setValue(event.target.value)}
						options={[
							{ value: EJECT, label: "Eject (empty drive)" },
							...(isos.data ?? []).map((i) => ({
								value: i.name,
								label: i.name,
							})),
						]}
					/>
				</Field>
			</div>
		</Dialog>
	);
}
