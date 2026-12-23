import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { attentionKey } from "./AttentionCard";

/** The id of a stuck move on Home is `machine-move:<uuid>`. */
export const moveUuidOf = (itemId: string): string =>
	itemId.slice("machine-move:".length);

/**
 * "Settle this move": a move that cannot finish by itself. It shows what neod sees on each box and what settling does about it, in
 * plain words, and it deletes nothing. A box that does not answer and is offline can be called gone for good: neod then decides from
 * the other box alone. The action asks for the password (it ends the reservation of the machine's name and disks).
 */
export function SettleMoveDialog({
	uuid,
	onClose,
}: {
	uuid: string;
	onClose: () => void;
}) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const queryClient = useQueryClient();
	const [lost, setLost] = useState<
		{ box: string; label: string } | undefined
	>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [done, setDone] = useState<string>();
	const plan = useQuery({
		queryKey: ["machines", "moveSettlePlan", uuid, lost?.box ?? null],
		queryFn: () =>
			trpcClient.machines.moveSettlePlan.query({
				uuid,
				...(lost ? { lost: lost.box } : {}),
			}),
		retry: false,
	});

	async function settle() {
		setBusy(true);
		setError(undefined);
		try {
			const out = await retryAfterConfirm(() =>
				trpcClient.machines.moveSettle.mutate({
					uuid,
					...(lost ? { lost: lost.box } : {}),
					opId: crypto.randomUUID(),
				}),
			);
			setDone(out.message);
			void queryClient.invalidateQueries({ queryKey: attentionKey });
			void queryClient.invalidateQueries({ queryKey: ["machines"] });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	}

	const data = plan.data;
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={data ? `Settle the move of ${data.name}` : "Settle this move"}
			subtitle="neod deletes nothing: it shows what is on each box and what settling does."
			icon="alert-triangle"
			tone="bad"
			size="sm"
			footer={
				done ? (
					<Button onClick={onClose}>Close</Button>
				) : (
					<>
						<Button onClick={onClose} disabled={busy}>
							Cancel
						</Button>
						<Button
							variant="danger"
							solid
							loading={busy}
							disabled={busy || !data?.will}
							onClick={() => void settle()}
						>
							Settle this move
						</Button>
					</>
				)
			}
		>
			<div className="stack-16">
				{done ? (
					<Banner kind="success" title="The move is settled">
						{done}
					</Banner>
				) : plan.isPending ? (
					<p className="dim" role="status">
						Looking at both boxes…
					</p>
				) : plan.isError ? (
					<Banner kind="error" title="neod could not look at the move">
						{errorText(plan.error)}
					</Banner>
				) : data ? (
					<>
						<section className="stack-8" aria-label="What neod sees">
							<h3>What neod sees</h3>
							<ul className="upd-list">
								{data.facts.map((line) => (
									<li key={line}>{line}</li>
								))}
							</ul>
						</section>
						{data.will ? (
							<section className="stack-8" aria-label="What settling does">
								<h3>What settling does</h3>
								<p>{data.will}</p>
							</section>
						) : (
							<Banner kind="warn" title="Nothing can be done yet">
								{data.refused}
							</Banner>
						)}
						{[
							...(lost ? [lost] : []),
							...data.away.filter((a) => a.canBeLost && a.box !== lost?.box),
						].map((a) => (
							<Checkbox
								key={a.box}
								label={`${a.label} is gone for good`}
								desc="It is offline now. neod then decides from the other box alone, and does not wait for it."
								checked={lost?.box === a.box}
								onChange={(event) =>
									setLost(
										event.target.checked
											? { box: a.box, label: a.label }
											: undefined,
									)
								}
							/>
						))}
					</>
				) : null}
				{error ? (
					<Banner kind="error" title="The move was not settled">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
