import type { BoxView, OriginalView } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { formatBytes } from "@/features/machines/format";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";

/** Deleting the original a move kept. It cannot be undone, and it asks for the password. */
export function DeleteOriginalDialog({
	original,
	boxes,
	onClose,
}: {
	original: OriginalView;
	boxes: ReadonlyMap<string, BoxView>;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const { name, uuid } = original;
	const fromName = boxes.get(original.fromBox)?.name ?? "its box";
	const toName = boxes.get(original.toBox)?.name ?? "the other box";

	async function remove() {
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.machines.originalDelete.mutate({
					uuid,
					opId: crypto.randomUUID(),
				}),
			);
			toast(`The original of ${name} on ${fromName} was deleted`, {
				kind: "success",
			});
			void queryClient.invalidateQueries({ queryKey: ["machines"] });
			onClose();
		} catch (cause) {
			if (!isConfirmCancelled(cause))
				setError(errorText(cause, "The original was not deleted."));
			setBusy(false);
		}
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
			title={`Delete the original of ${name}?`}
			icon="trash"
			tone="bad"
			size="sm"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="danger"
						solid
						loading={busy}
						onClick={() => void remove()}
					>
						Delete the original
					</Button>
				</>
			}
		>
			<div className="mch-mv">
				<Banner kind="warn" title="This cannot be undone">
					The disk files of the original on {fromName} are removed for good, and
					you cannot go back afterwards. {name} on {toName} is not touched.
				</Banner>
				<ul className="mch-mv-files" aria-label="Disk files that are deleted">
					{original.volumes.map((v) => (
						<li key={v.volume}>
							<span className="mono">{v.volume}</span>
							<span className="dim">{formatBytes(v.bytes)}</span>
						</li>
					))}
				</ul>
				<p className="dim t12">
					The UEFI variables and TPM state of the original, if it has any, stay
					in files on {fromName}: neod does not remove them.
				</p>
				{error ? (
					<Banner kind="error" title="Not done">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
