import type { BoxView, HwProgress } from "@neo/shared";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { useNow } from "@/features/machines/useMachines";
import { errorText } from "../../format";
import { HwHead } from "./HwHead";
import {
	minutesLeft,
	PART_ICON,
	PART_LABEL,
	partStates,
	sortParts,
} from "./model";
import { useCancelHwCheck, useHwRun } from "./queries";

/**
 * A check that runs: how far it is overall, what each part is doing, and Cancel. The box reports one position for the whole check
 * and a line of what it is doing now; the parts before it are done and the ones after it wait.
 */
export function HwRunning({
	box,
	progress,
}: {
	box: BoxView;
	progress: HwProgress;
}) {
	const toast = useToast();
	const now = useNow(5_000);
	const run = useHwRun(progress.id);
	const cancel = useCancelHwCheck(box.id);
	const parts = sortParts(
		run.data?.parts ?? (progress.part ? [progress.part] : []),
	);
	const states = partStates(parts, progress.part, progress.installing);
	// the server says it as data: the box's own line replaces the words of the message at its next look
	const cancelling =
		cancel.isPending || cancel.isSuccess || progress.cancelling;
	const away = box.link !== "online";
	const left =
		away || progress.cancelling
			? null
			: minutesLeft(progress.percent, progress.startedAt, now);
	return (
		<>
			<HwHead
				title={`Checking ${box.name}`}
				subtitle={
					left === null
						? "Results are saved when it finishes."
						: `About ${left} ${left === 1 ? "minute" : "minutes"} left. Results are saved when it finishes.`
				}
				back={{ label: "Boxes", href: "/settings/boxes" }}
			/>
			<div className="set-sections">
				<section aria-label="Progress">
					{away ? (
						<Banner kind="warn" title={`${box.name} cannot be reached`}>
							The check waits for it for up to 3 minutes, then ends as
							interrupted. The test files stay on the box until it is back.
						</Banner>
					) : null}
					<Progress
						label="Overall"
						right={`${Math.round(progress.percent)}%`}
						value={progress.percent}
					/>
					<p className="help" role="status" style={{ marginTop: 8 }}>
						{progress.installing ? "Installing the tools. " : ""}
						{progress.message}
					</p>
					<div className="card mt16">
						<div className="bx-prog">
							{parts.map((part) => {
								const state = states[part];
								return (
									<div
										key={part}
										className={`bx-prow${state === "wait" ? " is-wait" : ""}`}
									>
										<Tile icon={PART_ICON[part]} />
										<div>
											<b>{PART_LABEL[part]}</b>
											<div className="s">
												{state === "done"
													? "Done."
													: state === "run"
														? progress.message
														: "Waiting"}
											</div>
											{state === "run" ? (
												<Progress
													indeterminate
													ariaLabel={`${PART_LABEL[part]} check`}
												/>
											) : null}
										</div>
										{state === "done" ? (
											<Badge kind="success" icon="check-circle">
												Done
											</Badge>
										) : state === "run" ? (
											<Badge kind="info" icon="loader">
												Running
											</Badge>
										) : (
											<Badge>Waiting</Badge>
										)}
									</div>
								);
							})}
						</div>
					</div>
					<div className="bx-sum">
						<p className="grow">
							{away
								? `Cancel takes effect when ${box.name} is back, and then removes the test files it wrote.`
								: "Cancel stops the check now and removes the test files it wrote."}
							{progress.installing
								? " While the tools are being installed it stops as soon as that is over."
								: ""}
						</p>
						<Button
							variant="danger"
							icon="x"
							loading={cancel.isPending}
							disabled={cancelling}
							onClick={() =>
								cancel.mutate(undefined, {
									onError: (error) =>
										toast("Could not cancel the check", {
											kind: "error",
											sub: errorText(error),
										}),
								})
							}
						>
							{cancelling ? "Cancelling…" : "Cancel check"}
						</Button>
					</div>
				</section>
			</div>
		</>
	);
}
