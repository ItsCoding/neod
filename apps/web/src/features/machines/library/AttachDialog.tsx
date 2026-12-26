import type { IsoImage } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Select } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { messageOf } from "@/features/machines/detail/queries";
import { boxOfImage } from "@/features/machines/library/image-boxes";
import { isoListKey } from "@/features/machines/queries";
import { useMachines } from "@/features/machines/useMachines";
import { trpcClient } from "@/lib/trpc";

/** Puts the image in the first drive of the chosen machine (`machines.cdrom.set`). */
export function AttachDialog({
	image,
	onClose,
}: {
	image: IsoImage;
	onClose: () => void;
}) {
	const all = useMachines().machines;
	// a drive reads from the library of its own box
	const machines = all.filter((m) => m.box === boxOfImage(image));
	const queryClient = useQueryClient();
	const toast = useToast();
	const [picked, setMachine] = useState("");
	// the list can arrive after the dialog opened: without a choice the first one is meant
	const machine = picked || (machines[0]?.name ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function attach() {
		setBusy(true);
		setError(null);
		try {
			await trpcClient.machines.cdrom.set.mutate({
				name: machine,
				image: { pool: image.pool, volume: image.name },
				opId: crypto.randomUUID(),
			});
			await queryClient.invalidateQueries({ queryKey: isoListKey });
			toast(`${image.name} attached to ${machine}`, { kind: "success" });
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
			title="Attach image"
			subtitle={image.name}
			icon="cd"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={!machine}
						onClick={() => void attach()}
					>
						Attach
					</Button>
				</>
			}
		>
			<div className="stack-16">
				{error ? <Banner kind="error">{error}</Banner> : null}
				{machines.length === 0 ? (
					<Banner kind="info">
						{all.length === 0
							? "There are no machines yet. Create one from this image instead."
							: "No machine is on the box of this image. Create one from this image instead."}
					</Banner>
				) : (
					<Field
						label="Machine"
						htmlFor="attach-machine"
						help="The image goes into the machine's CD drive. Eject it there when you are done."
					>
						<Select
							id="attach-machine"
							value={machine}
							onChange={(event) => setMachine(event.target.value)}
							options={machines.map((m) => ({ value: m.name, label: m.name }))}
						/>
					</Field>
				)}
			</div>
		</Dialog>
	);
}
