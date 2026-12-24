import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";

type Choice = "leave" | "back";

const COPY: Record<
	Choice,
	{ button: string; title: string; says: (m: string) => string }
> = {
	leave: {
		button: "Leave it as it is",
		title: "Leave it as it is?",
		says: (m) =>
			`${m} keeps the UEFI and TPM state it has now; what the restore staged and the earlier state neo kept are cleared away (a copy stays on its box, in /var/lib/libvirt/neo-firmware).`,
	},
	back: {
		button: "Put the old state back",
		title: "Put the old state back?",
		says: (m) =>
			`${m} gets the UEFI and TPM state back that it had before the restore; what it wrote to its UEFI and TPM state since is replaced (a copy stays on its box, in /var/lib/libvirt/neo-firmware).`,
	},
};

/** The typed confirmation of one choice: says in one sentence what it does, and stays open when it is refused. */
function ChoiceDialog({
	jobId,
	machine,
	choice,
	onClose,
}: {
	jobId: string;
	machine: string;
	choice: Choice;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const [typed, setTyped] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const copy = COPY[choice];
	const inputId = `fw-choice-${jobId}-${choice}`;

	async function run() {
		setBusy(true);
		setError(undefined);
		try {
			await retryAfterConfirm(() =>
				trpcClient.backups.firmwareChoice.mutate({
					jobId,
					choice,
					confirmName: typed.trim(),
				}),
			);
			await queryClient.invalidateQueries({ queryKey: ["attention"] });
			onClose();
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={copy.title}
			icon="alert-triangle"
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
						disabled={busy || typed.trim() !== machine}
						onClick={() => void run()}
					>
						{copy.button}
					</Button>
				</>
			}
		>
			<div className="stack-16">
				<p>{copy.says(machine)}</p>
				<Field label={`Type ${machine} to confirm`} htmlFor={inputId}>
					<Input
						id={inputId}
						value={typed}
						autoComplete="off"
						onChange={(event) => setTyped(event.target.value)}
					/>
				</Field>
				{error ? (
					<Banner kind="error" title="Nothing was changed">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}

/**
 * The buttons of the Home item of a restore whose UEFI and TPM state neo left for the owner: "Leave it as it is", and "Put the old
 * state back" where the kept earlier state fits the disks the machine is on. Each asks first.
 */
export function FirmwareChoice({
	jobId,
	machine,
	back,
}: {
	jobId: string;
	machine: string;
	back: boolean;
}) {
	const [open, setOpen] = useState<Choice | null>(null);
	return (
		<>
			<Button size="sm" onClick={() => setOpen("leave")}>
				Leave it as it is…
			</Button>
			{back ? (
				<Button size="sm" variant="danger" onClick={() => setOpen("back")}>
					Put the old state back…
				</Button>
			) : null}
			{open ? (
				<ChoiceDialog
					jobId={jobId}
					machine={machine}
					choice={open}
					onClose={() => setOpen(null)}
				/>
			) : null}
		</>
	);
}
