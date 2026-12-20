import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Sheet } from "@/components/ui/dialog";
import { Field, Textarea } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import type { VulnSelection } from "./queries";
import { vulnsKey } from "./queries";

/**
 * Ignore one finding on one target, with a note of why it is safe. An ignored finding leaves the list and the counts
 * (Show ignored brings it back); the note stays with it. A small dialog on a desktop, a bottom sheet on a phone.
 */
export function IgnorePopover({
	target,
	targetName,
	onClose,
}: {
	target: VulnSelection;
	targetName: string;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const [note, setNote] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();

	async function ignore() {
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.maintenance.vulns.ignore.mutate({
				...target,
				...(note.trim() ? { note: note.trim() } : {}),
			});
			await queryClient.invalidateQueries({ queryKey: vulnsKey });
			toast("Ignored. Show ignored brings it back.");
			onClose();
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Sheet
			open
			onOpenChange={(open) => !open && onClose()}
			title="Ignore finding"
			subtitle={`${target.cve} on ${targetName}`}
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={busy}
						disabled={busy}
						onClick={() => void ignore()}
					>
						Ignore
					</Button>
				</>
			}
		>
			<Field
				label="Note"
				htmlFor="mx-ignore-note"
				optional
				help="Why it is safe to ignore. Shown with the finding."
			>
				<Textarea
					id="mx-ignore-note"
					rows={3}
					maxLength={300}
					placeholder="Why it is safe to ignore"
					value={note}
					onChange={(e) => setNote(e.target.value)}
				/>
			</Field>
			{error ? (
				<Banner kind="error" title="Could not ignore it">
					{error}
				</Banner>
			) : null}
		</Sheet>
	);
}
