import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { stackHref } from "@/features/docker/format";
import { JOB_FAILURES, waitsForApproval } from "@/features/docker/JobLog";
import {
	imageProjectsKey,
	imagesKey,
	stacksKey,
} from "@/features/docker/queries";
import { type Approved, DeployWaiting } from "@/features/docker/stack/Approval";
import { messageOf, useStackIdsAtOpen } from "@/features/docker/useStacks";
import { trpcClient } from "@/lib/trpc";

type Status =
	"waiting" | "running" | "done" | "approval" | "failed" | "not-started";

const LABEL: Record<Status, string> = {
	waiting: "Waiting",
	running: "Redeploying…",
	done: "Redeployed",
	approval: "Waiting for approval",
	failed: "Failed",
	"not-started": "Not started",
};

const POLL_MS = 1000;

/** What `settled` answers for a deploy that stopped for the owner: not a failure, and not redeployed either. */
const APPROVAL = Symbol("approval");

/** Waits for the deploy job; null when it deployed, else why it did not. */
async function settled(jobId: string, alive: () => boolean) {
	while (alive()) {
		const job = await trpcClient.jobs.get.query({ id: jobId });
		if (job.state === "succeeded")
			return waitsForApproval(job) ? APPROVAL : null;
		if ((JOB_FAILURES as readonly string[]).includes(job.state))
			return job.message || "The deploy stopped early.";
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
	}
	return "The page was closed before the deploy ended; it keeps running.";
}

/**
 * Redeploys the stacks that run an older build, one after the other (the server runs one deploy per stack, and a failure
 * should stop the rest). Nothing is acknowledged here: a stack whose compose file needs a risk tick or an approval stops
 * the run, and its page is the place to do that.
 */
export function RedeployStacksDialog({
	stacks,
	onClose,
}: {
	stacks: string[];
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	// the stacks as they are now: one made again under the same name before its turn is not deployed
	const opened = useStackIdsAtOpen("redeploy");
	const [status, setStatus] = useState<Record<string, Status>>(() =>
		Object.fromEntries(stacks.map((s) => [s, "waiting" as Status])),
	);
	const [started, setStarted] = useState(false);
	const [finished, setFinished] = useState(false);
	const [stopped, setStopped] = useState<{ stack: string; reason: string }>();
	/** The stack whose deploy stopped for the owner. */
	const [waits, setWaits] = useState<string>();
	const mounted = useRef(true);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	const alive = () => mounted.current;
	const set = (stack: string, next: Status) =>
		setStatus((prev) => ({ ...prev, [stack]: next }));

	/** How one stack's deploy ended, on its row; false when the run stops here. */
	const end = (stack: string, outcome: Awaited<ReturnType<typeof settled>>) => {
		if (outcome === null) set(stack, "done");
		else if (outcome === APPROVAL) {
			set(stack, "approval");
			setWaits(stack);
		} else {
			set(stack, "failed");
			setStopped({ stack, reason: outcome });
		}
		return outcome === null;
	};

	const refresh = () => {
		void queryClient.invalidateQueries({ queryKey: stacksKey });
		void queryClient.invalidateQueries({ queryKey: imagesKey });
		void queryClient.invalidateQueries({ queryKey: imageProjectsKey });
	};

	/** The owner approved the stack the run stopped at: its deploy is followed to the end like the others. */
	const follow = async (stack: string, approved: Approved) => {
		setWaits(undefined);
		setFinished(false);
		set(stack, "running");
		let outcome: Awaited<ReturnType<typeof settled>>;
		try {
			outcome = await settled(approved.jobId, alive);
		} catch (cause) {
			outcome = messageOf(cause, "The deploy could not be followed.");
		}
		end(stack, outcome);
		setFinished(true);
		refresh();
	};

	const run = async () => {
		setStarted(true);
		let at = 0;
		for (const stack of stacks) {
			at += 1;
			set(stack, "running");
			let outcome: Awaited<ReturnType<typeof settled>>;
			try {
				const result = await trpcClient.stacks.deploy.mutate({
					name: stack,
					...opened.idOf(stack),
					opId: crypto.randomUUID(),
					acknowledge: [],
				});
				outcome = await settled(result.jobId, alive);
			} catch (cause) {
				outcome = messageOf(cause, "The deploy could not be started.");
			}
			if (!end(stack, outcome)) {
				for (const rest of stacks.slice(at)) set(rest, "not-started");
				break;
			}
		}
		setFinished(true);
		refresh();
	};

	const running = started && !finished;
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !running && onClose()}
			title={`Redeploy ${stacks.length} ${stacks.length === 1 ? "stack" : "stacks"}`}
			subtitle="They run an older build of the image; a redeploy recreates their containers"
			icon="rocket"
			size="md"
			persistent={running}
			footer={
				started ? (
					<Button variant="primary" disabled={running} onClick={onClose}>
						{running ? "Redeploying…" : "Close"}
					</Button>
				) : (
					<>
						<Button onClick={onClose}>Cancel</Button>
						<Button
							variant="primary"
							icon="rocket"
							disabled={opened.reading}
							onClick={() => void run()}
						>
							Redeploy
						</Button>
					</>
				)
			}
		>
			<div className="stack-16">
				<ul className="dkr-redeploy">
					{stacks.map((stack) => {
						const state = status[stack] ?? "waiting";
						return (
							<li key={stack} data-state={state}>
								<Icon
									name={
										state === "done"
											? "check"
											: state === "failed"
												? "x"
												: state === "running"
													? "refresh"
													: "clock"
									}
									size="sm"
								/>
								<b className="mono">{stack}</b>
								<span className="dim">{LABEL[state]}</span>
							</li>
						);
					})}
				</ul>
				{waits ? (
					<DeployWaiting
						name={waits}
						onStarted={(approved) => void follow(waits, approved)}
					/>
				) : null}
				{stopped ? (
					<Banner
						kind="error"
						title={`Stopped at ${stopped.stack}`}
						action={
							<NavLink href={stackHref(stopped.stack)} onClick={onClose}>
								{`Open ${stopped.stack}`}
							</NavLink>
						}
					>
						{stopped.reason}
					</Banner>
				) : null}
				{finished && stacks.every((s) => status[s] === "done") ? (
					<Banner kind="success" title="All stacks run the latest build" />
				) : null}
			</div>
		</Dialog>
	);
}
