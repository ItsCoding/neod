import type { BoxView } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { trpcCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { boxesKey } from "./queries";

/** What the owner runs on a box that was away when it was removed, so it lets go of the panel's key. */
export const LEAVE_COMMAND = "sudo neo box leave";

/**
 * Takes a box out of the panel. Removing deletes the panel's key on the box and the pin here; nothing on the box is stopped. When
 * the panel still lists machines on the box, the call is refused and the dialog offers to forget them (they keep running there).
 * A box that could not delete its own key (it was offline) leaves the dialog open with the command to run on it.
 */
export function RemoveBoxDialog({
	box,
	onClose,
}: {
	box: BoxView;
	onClose: () => void;
}) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const queryClient = useQueryClient();
	const toast = useToast();
	const [forget, setForget] = useState(false);
	const [conflict, setConflict] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [removed, setRemoved] = useState<{ released: boolean }>();

	async function remove() {
		setBusy(true);
		setError(undefined);
		try {
			const result = await retryAfterConfirm(() =>
				trpcClient.boxes.remove.mutate({ id: box.id, forget }),
			);
			await queryClient.invalidateQueries({ queryKey: boxesKey });
			if (result.released) {
				toast(`${box.name} was removed. Its key is deleted on both sides.`, {
					kind: "success",
				});
				onClose();
			} else setRemoved(result);
		} catch (cause) {
			if (trpcCode(cause) === "CONFLICT") setConflict(true);
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	}

	if (removed)
		return (
			<Dialog
				open
				onOpenChange={(open) => !open && onClose()}
				title={`${box.name} was removed`}
				icon="check-circle"
				size="sm"
				footer={
					<Button variant="primary" onClick={onClose}>
						Done
					</Button>
				}
			>
				<Banner kind="warn" title={`${box.name} still holds its key`}>
					It was not reachable, so it could not delete the key itself. Run{" "}
					<span className="mono">{LEAVE_COMMAND}</span> on it, so the panel
					cannot get in any more.
				</Banner>
			</Dialog>
		);

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={`Remove ${box.name}?`}
			icon="trash"
			tone="bad"
			size="sm"
			closeDisabled={busy}
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="danger"
						solid
						icon="trash"
						loading={busy}
						disabledReason={
							conflict && !forget
								? `${box.name} still has machines and apps in the panel. Tick the box to forget them first.`
								: undefined
						}
						onClick={() => void remove()}
					>
						Remove {box.name}
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<p className="t2">
					Removing deletes the panel's key on {box.name} and its pin here.
					Nothing on {box.name} is stopped, and you can add it again later.
				</p>
				{box.link === "offline" ? (
					<Banner kind="info" title={`${box.name} is offline`}>
						It cannot delete its own key now. After you remove it, run{" "}
						<span className="mono">{LEAVE_COMMAND}</span> on it.
					</Banner>
				) : null}
				{conflict ? (
					<Checkbox
						label="Forget them, and remove it anyway"
						desc="The machines and apps keep running on it. The panel stops showing them."
						checked={forget}
						onChange={(event) => setForget(event.target.checked)}
					/>
				) : null}
				{error ? (
					<Banner kind="error" title={`${box.name} was not removed`}>
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
