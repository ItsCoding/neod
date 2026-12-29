import type { IsoImage } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { messageOf } from "@/features/machines/detail/queries";
import { isoListKey } from "@/features/machines/queries";
import { trpcClient } from "@/lib/trpc";

/**
 * Deletes the image file from the library. The server refuses while a running machine has it attached (CONFLICT);
 * that message is shown here and the dialog stays open.
 */
export function DeleteImageDialog({
	image,
	boxName,
	onClose,
}: {
	image: IsoImage;
	/** The box whose library holds the file, said only with a second box. */
	boxName?: string;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	async function remove() {
		setBusy(true);
		setError(null);
		try {
			await trpcClient.iso.delete.mutate({
				name: image.name,
				pool: image.pool,
				...(image.box ? { box: image.box } : {}),
			});
			await queryClient.invalidateQueries({ queryKey: isoListKey });
			onClose();
		} catch (failure) {
			setError(messageOf(failure));
			setBusy(false);
		}
	}

	const names = (how: "attached" | "source") =>
		image.usedBy
			.filter((u) => u.how === how)
			.map((u) => u.machine)
			.join(", ");
	const attached = names("attached");
	const madeFrom = names("source");

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={`Delete ${image.name}?`}
			subtitle={`The file is removed from the library${boxName ? ` of ${boxName}` : ""}. This cannot be undone.`}
			icon="trash"
			tone="bad"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="danger"
						solid
						loading={busy}
						onClick={() => void remove()}
					>
						Delete image
					</Button>
				</>
			}
		>
			{error ? <Banner kind="error">{error}</Banner> : null}
			<p className="dim">
				{attached
					? `Used by ${attached}. Eject it there first if a machine is running.`
					: "Nothing uses this image."}
			</p>
			{madeFrom ? (
				<p className="dim">
					Made from it: {madeFrom}. They are copies and keep working.
				</p>
			) : null}
		</Dialog>
	);
}
