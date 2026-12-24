import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText } from "@/features/settings/format";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { attentionKey } from "./AttentionCard";
import "./settle.css";

/** The id of a stuck move on Home is `machine-move:<uuid>`. */
export const moveUuidOf = (itemId: string): string =>
	itemId.slice("machine-move:".length);

/** The way into the dialog, on Home and in Machines. */
export function SettleMoveButton({ onClick }: { onClick: () => void }) {
	return (
		<Button size="sm" onClick={onClick}>
			Settle this move…
		</Button>
	);
}

/**
 * The open dialog of a list of notices. It is held by the list, not by the notice it was opened from: settling takes that notice away,
 * and the dialog still has to say what was done.
 */
export function useSettleMove() {
	const [uuid, setUuid] = useState<string>();
	return {
		isOpen: uuid !== undefined,
		open: (itemId: string) => setUuid(moveUuidOf(itemId)),
		dialog: uuid ? (
			<SettleMoveDialog uuid={uuid} onClose={() => setUuid(undefined)} />
		) : null,
	};
}

/**
 * "Settle this move": a move that cannot finish by itself. It shows what neod sees on each box and what settling does about it, in
 * plain words, and it deletes nothing. A box that does not answer and is offline can be called gone for good: neod then decides from
 * the other box alone, and what the owner risks with that is said before the box is ticked. A machine that two boxes define gets one
 * button per box ("Keep the one on box N"). The action asks for the password (it ends the reservation of the machine's name and disks).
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
	// the server's words for a box that was called gone and answers again
	const [back, setBack] = useState<string>();
	const plan = useQuery({
		queryKey: ["machines", "moveSettlePlan", uuid, lost?.box ?? null],
		queryFn: () =>
			trpcClient.machines.moveSettlePlan.query({
				uuid,
				...(lost ? { lost: lost.box } : {}),
			}),
		retry: false,
		// a plan is what the boxes say now, never what they said when it was read before
		staleTime: 0,
		gcTime: 0,
	});

	const data = plan.data;
	// neod ended the move, or it was settled from elsewhere: that is no failure
	const over = plan.isError && neoCode(plan.error) === "NOT_FOUND";

	// The box that was called gone for good is back: the tick goes (the server takes it for offline boxes only), and the plan is read
	// again without it.
	const returned =
		lost !== undefined && plan.isError && neoCode(plan.error) === "CONFLICT";
	useEffect(() => {
		if (!returned) return;
		setBack(errorText(plan.error));
		setLost(undefined);
	}, [returned, plan.error]);

	// The owner settles by the plan on the screen: the choice and the plan's digest go with it, and a plan that changed is refused by the
	// server (the new one is then shown).
	async function settle(choice: string) {
		if (!data) return;
		setBusy(true);
		setError(undefined);
		try {
			const out = await retryAfterConfirm(() =>
				trpcClient.machines.moveSettle.mutate({
					uuid,
					...(lost ? { lost: lost.box } : {}),
					choice,
					seen: data.seen,
					opId: crypto.randomUUID(),
				}),
			);
			setDone(out.message);
			void queryClient.invalidateQueries({ queryKey: attentionKey });
			// (not the plan on the screen: the result is said under the title it was read with)
			void queryClient.invalidateQueries({
				queryKey: ["machines"],
				predicate: (query) => query.queryKey[1] !== "moveSettlePlan",
			});
		} catch (cause) {
			setError(errorText(cause));
			void plan.refetch();
		} finally {
			setBusy(false);
		}
	}

	const several = (data?.choices.length ?? 0) > 1;
	// defined on two boxes: the choice is which one stays
	const two = several && data?.choices.every((c) => c.id.startsWith("keep:"));
	const buttons = (data?.choices.length ? data.choices : [null]).map((c) => (
		<Button
			key={c?.id ?? "none"}
			variant="danger"
			solid
			loading={busy}
			disabled={busy || !c}
			onClick={() => c && void settle(c.id)}
		>
			{c?.label ?? "Settle this move"}
		</Button>
	));
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			title={
				data
					? two
						? `${data.name} is on two boxes`
						: `Settle the move of ${data.name}`
					: "Settle this move"
			}
			subtitle="neod deletes nothing: it shows what is on each box and what settling does."
			icon="alert-triangle"
			tone="bad"
			size="sm"
			footer={
				done || over ? (
					<Button onClick={onClose}>Close</Button>
				) : (
					<>
						<Button onClick={onClose} disabled={busy}>
							Cancel
						</Button>
						{several ? (
							<fieldset
								className="stl-choices"
								aria-label={two ? "Which one to keep" : "What to do"}
							>
								{buttons}
							</fieldset>
						) : (
							buttons
						)}
					</>
				)
			}
		>
			<div className="stack-16">
				{done ? (
					<Banner kind="success" title="The move is settled">
						{done}
					</Banner>
				) : over ? (
					<Banner kind="info" title="This move is already over">
						There is nothing left to settle.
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
						<section className="stack-8 stl-sec" aria-label="What neod sees">
							<h3>What neod sees</h3>
							<ul className="stl-facts">
								{data.facts.map((line) => (
									<li key={line}>{line}</li>
								))}
							</ul>
						</section>
						{data.warning ? (
							<Banner kind="warn" title="What you risk">
								{data.warning}
							</Banner>
						) : null}
						{data.choices.length > 0 ? (
							<section
								className="stack-8 stl-sec"
								aria-label="What settling does"
							>
								<h3>{two ? "Choose the one to keep" : "What settling does"}</h3>
								{data.choices.map((c) => (
									<div key={c.id} className="stack-8">
										{several ? <strong>{c.label}</strong> : null}
										<p>{c.will}</p>
									</div>
								))}
							</section>
						) : (
							<Banner kind="warn" title="Nothing can be done yet">
								{data.refused}
							</Banner>
						)}
						{back && !error ? (
							<Banner kind="warn" title="The box is back">
								{back}
							</Banner>
						) : null}
						{[
							...(lost ? [lost] : []),
							...data.away.filter((a) => a.canBeLost && a.box !== lost?.box),
						].map((a) => (
							<Checkbox
								key={a.box}
								label={`${a.label} is gone for good`}
								// once it is ticked, the warning above the choice says what that risks
								desc={
									lost?.box === a.box
										? "It is offline now, and neod cannot see it."
										: `It is offline now, and neod cannot see it. neod then decides from the other box alone. If ${a.label} is only unreachable, ${data.name} may still run there; if it comes back, ${data.name} is on both boxes, neod starts neither, and Home asks you which one to keep. What is only on ${a.label} is not on the other box.`
								}
								checked={lost?.box === a.box}
								onChange={(event) => {
									setBack(undefined);
									setLost(
										event.target.checked
											? { box: a.box, label: a.label }
											: undefined,
									);
								}}
							/>
						))}
					</>
				) : null}
				{error && !over && !done ? (
					<Banner kind="error" title="The move was not settled">
						{error}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
