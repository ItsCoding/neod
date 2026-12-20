import type { Machine } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { detailKey, messageOf } from "@/features/machines/detail/queries";
import { trpcClient } from "@/lib/trpc";

/** Sets or clears the display title. The domain name never changes. */
export function RenameDialog({
	machine,
	onClose,
}: {
	machine: Machine;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const [title, setTitle] = useState(machine.title ?? "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function save() {
		setBusy(true);
		setError(null);
		try {
			await trpcClient.machines.rename.mutate({
				name: machine.name,
				title: title.trim() || null,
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
			title="Rename machine"
			subtitle={`Shown in the list. The name ${machine.name} stays the same.`}
			icon="list"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button variant="primary" loading={busy} onClick={() => void save()}>
						Save
					</Button>
				</>
			}
		>
			{error ? <Banner kind="error">{error}</Banner> : null}
			<Field label="Title" htmlFor="rename-title" optional>
				<Input
					id="rename-title"
					value={title}
					maxLength={60}
					placeholder={machine.name}
					onChange={(event) => setTitle(event.target.value)}
				/>
			</Field>
		</Dialog>
	);
}
