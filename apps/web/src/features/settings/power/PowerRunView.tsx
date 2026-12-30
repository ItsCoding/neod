import type { PowerRun, PowerStatus } from "@neo/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import { errorText } from "@/lib/errors";
import { formatTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { powerStatusKey } from "./queries";

const KIND = {
	done: "success",
	failed: "error",
	cancelled: "info",
	unknown: "warn",
} as const;

const titleOf = (run: PowerRun): string => {
	const what = run.action === "reboot" ? "restart" : "switch-off";
	switch (run.state) {
		case "done":
			return run.action === "reboot" ? "Restarted" : "Switched off";
		case "failed":
			return `The ${what} did not work`;
		case "cancelled":
			return `The ${what} was cancelled`;
		default:
			return `Not known how the ${what} went`;
	}
};

/** One run: what happens now with what can still be done about it, or how it ended. */
export function PowerRunView({ run }: { run: PowerRun }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const viewOnly = useViewLevel("settings");
	const [forcing, setForcing] = useState(false);
	const failed = (title: string) => (error: unknown) =>
		toast(title, { kind: "error", sub: errorText(error) });
	const keep = (status: PowerStatus) =>
		queryClient.setQueryData(powerStatusKey, status);
	const cancel = useMutation({
		mutationFn: () => trpcClient.ops.power.cancel.mutate({ id: run.id }),
		onSuccess: keep,
		onError: failed("It could not be cancelled"),
	});
	const force = () =>
		trpcClient.ops.power.force.mutate({ id: run.id }).then(keep);
	const again = useMutation({
		mutationFn: () => trpcClient.ops.power.startAgain.mutate({ id: run.id }),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: powerStatusKey }),
		onError: failed("The machines were not started"),
	});
	const names = run.stopped.names?.join(", ");

	if (run.state !== "running")
		return (
			<Banner
				kind={KIND[run.state]}
				title={titleOf(run)}
				action={
					run.canStartAgain && !viewOnly ? (
						<Button
							size="sm"
							icon="play"
							loading={again.isPending}
							onClick={() => again.mutate()}
						>
							Start the machines again
						</Button>
					) : undefined
				}
			>
				{run.text}
				{run.canStartAgain && names ? ` Off: ${names}.` : null}
				{run.endedAt === null ? null : ` (${formatTime(run.endedAt)})`}
			</Banner>
		);
	return (
		<div className="pw-run">
			<Icon name="loader" spin />
			<div className="pw-run-t">
				<b>
					{run.action === "reboot"
						? `Restarting ${run.name}`
						: `Switching off ${run.name}`}
				</b>
				<p role="status">{run.text}</p>
			</div>
			{!viewOnly && (run.canCancel || run.canForce) ? (
				<div className="pw-run-acts">
					{run.canForce ? (
						<Button size="sm" onClick={() => setForcing(true)}>
							Do not wait…
						</Button>
					) : null}
					{run.canCancel ? (
						<Button
							size="sm"
							loading={cancel.isPending}
							onClick={() => cancel.mutate()}
						>
							Cancel the {run.action === "reboot" ? "restart" : "switch-off"}
						</Button>
					) : null}
				</div>
			) : null}
			<ConfirmDialog
				open={forcing}
				onOpenChange={setForcing}
				danger
				title="Take the power from the machines?"
				message="The machines that are still shutting down are switched off at once, as if their plug was pulled. What they have not saved is lost."
				confirmLabel="Switch them off now"
				onConfirm={force}
			/>
		</div>
	);
}
