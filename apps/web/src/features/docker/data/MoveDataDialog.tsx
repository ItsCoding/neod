import type { StackDataPlace, StackDataView } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, Field, Select } from "@/components/ui/fields";
import { useJobRefusal } from "@/features/access/FullAccessOnly";
import { MoveFailed, MoveProgress } from "@/features/disk/MoveJob";
import { UNUSED } from "@/features/docker/data/queries";
import { formatSize } from "@/features/docker/format";
import { refreshVolumes, stackDetailKey } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { placeOptions, placeText } from "@/features/machines/places";
import { trpcClient } from "@/lib/trpc";
import { useWatchJob } from "@/lib/use-watch-job";

/**
 * Moves the data of an app to another disk (`stacks.data.move`). The app is off meanwhile; closing the dialog does not stop the move, and
 * opening it again shows it. Single volumes and folders can be picked under "More".
 */
export function MoveDataDialog({
	name,
	view,
	onClose,
}: {
	name: string;
	view: StackDataView;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const { items, places } = view;
	const here = new Set(items.map((i) => i.place));
	const only = here.size === 1 ? [...here][0] : undefined;
	// a place everything is on already is no choice
	const from = view.placeGone
		? undefined
		: items.length === 0
			? view.place
			: only;
	const options = placeOptions(places, from);
	const [to, setTo] = useState<StackDataPlace | "">(
		options.find((o) => !o.disabled)?.value ?? "",
	);
	const [stop, setStop] = useState(false);
	const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [jobId, setJobId] = useState(view.jobId);
	/** There was nothing to copy: the place for later data was set. */
	const [set, setSet] = useState(false);
	const refused = useJobRefusal("stack.data-move");
	const { job, done: ended } = useWatchJob(jobId, {
		onDone: () => {
			refreshVolumes(queryClient);
			void queryClient.invalidateQueries({ queryKey: stackDetailKey(name) });
		},
	});
	const running = jobId !== null && !ended;
	const moved = set || (ended && job?.state === "succeeded");

	const picked = items.filter((i) => i.place !== to && !left.has(i.id));
	const bytes = picked.reduce((sum, i) => sum + (i.bytes ?? 0), 0);
	const target = places.find((p) => p.place === to);
	const blocked =
		refused ??
		view.blocked ??
		(!target
			? "There is no other disk that is connected."
			: items.length > 0 && picked.length === 0 && !view.placeGone
				? "Pick what to move."
				: target.freeBytes !== null && target.freeBytes < bytes
					? `${target.name} has not enough room for this.`
					: view.running && picked.length > 0 && !stop
						? `${name} has to stop for this. Tick the box, or stop it first.`
						: undefined);

	async function start() {
		if (!to) return;
		setBusy(true);
		setError(null);
		setJobId(null);
		try {
			const result = await trpcClient.stacks.data.move.mutate({
				name,
				to,
				...(left.size > 0 ? { items: picked.map((i) => i.id) } : {}),
				stop: view.running && stop,
				opId: crypto.randomUUID(),
			});
			setJobId(result.jobId);
			if (result.jobId === null) {
				setSet(true);
				refreshVolumes(queryClient);
			}
		} catch (failure) {
			setError(messageOf(failure));
		} finally {
			setBusy(false);
		}
	}

	async function cancel() {
		if (!jobId) return;
		try {
			await trpcClient.jobs.cancel.mutate({ id: jobId });
		} catch (failure) {
			setError(messageOf(failure));
		}
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Move data"
			subtitle={name}
			icon="hard-drive"
			footer={
				<>
					{running ? (
						<Button
							disabledReason={refused ?? undefined}
							onClick={() => void cancel()}
						>
							Stop the move
						</Button>
					) : null}
					<Button onClick={onClose}>{moved ? "Done" : "Close"}</Button>
					{!moved && !running ? (
						<Button
							variant="primary"
							loading={busy}
							disabledReason={blocked}
							onClick={() => void start()}
						>
							{ended ? "Try again" : "Move data"}
						</Button>
					) : null}
				</>
			}
		>
			<div className="stack-16">
				{!running && !moved ? (
					<>
						<p className="dim">
							{items.length === 0
								? `${name} has no data yet. What it gets later goes to the disk you choose.`
								: `This moves the data of the whole app, for all of its containers. ${
										only
											? `It is on ${placeText(only, places)} now.`
											: "It is on more than one disk now."
									}`}
						</p>
						<Field label="Move to" htmlFor="move-data-to">
							<Select
								id="move-data-to"
								value={to}
								onChange={(event) =>
									setTo(event.target.value as StackDataPlace)
								}
								options={options}
							/>
						</Field>
						{view.running && items.length > 0 ? (
							<Checkbox
								label={`Stop ${name} for this`}
								desc="It is off while its data is copied and checked, and is started again afterwards. When the move fails it goes on from the old place, unless it may already have written to the new one."
								checked={stop}
								onChange={(event) => setStop(event.target.checked)}
							/>
						) : null}
						{items.length > 0 ? (
							<p className="dim t12">
								The old copy stays until you delete it, on this app's Storage
								tab.
							</p>
						) : null}
						{items.length > 1 || view.fixed.length > 0 ? (
							<details className="data-more">
								<summary>More</summary>
								<div className="stack-12">
									{items.length > 1 ? (
										<div className="data-pick">
											{items.map((i) => (
												<Checkbox
													key={i.id}
													label={i.name}
													desc={[
														i.place === to
															? `is on ${placeText(i.place, places)} already`
															: `on ${placeText(i.place, places)}`,
														i.bytes === null ? null : formatSize(i.bytes),
														i.uses.length === 0 ? UNUSED : null,
													]
														.filter(Boolean)
														.join(" · ")}
													disabled={i.place === to}
													checked={i.place !== to && !left.has(i.id)}
													onChange={(event) => {
														const next = new Set(left);
														if (event.target.checked) next.delete(i.id);
														else next.add(i.id);
														setLeft(next);
													}}
												/>
											))}
										</div>
									) : null}
									{view.fixed.length > 0 ? (
										<div>
											<b>Stays where it is</b>
											<ul className="data-fixed">
												{view.fixed.map((f) => (
													<li key={`${f.kind}:${f.name}`}>
														<span className="mono">{f.name}</span>
														<span className="dim">{f.reason}</span>
													</li>
												))}
											</ul>
										</div>
									) : null}
								</div>
							</details>
						) : null}
					</>
				) : null}
				{running ? <MoveProgress job={job} /> : null}
				{error ? (
					<Banner kind="error" title="That did not work">
						{error}
					</Banner>
				) : null}
				{ended && !moved && job ? (
					<MoveFailed job={job} title="The data was not moved" />
				) : null}
				{moved ? (
					<Banner
						kind="success"
						title={set ? "The place was set" : "The data was moved"}
					>
						{set
							? `New data of ${name} goes to ${target?.name ?? "that disk"}.`
							: (job?.message ?? "")}
					</Banner>
				) : null}
			</div>
		</Dialog>
	);
}
