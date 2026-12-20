import {
	DEFAULT_PLAN_OPTIONS,
	TAKEOUT_ERROR_TEXT,
	type TakeoutPlanOptions,
	type TakeoutView,
} from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty } from "@/components/ui/empty";
import { Checkbox } from "@/components/ui/fields";
import { trpcClient } from "@/lib/trpc";
import { ApplyHistory } from "./ApplyHistory";
import { ImmichConnect, StoredConnection } from "./ImmichConnect";
import { PlanPreview } from "./PlanPreview";
import { useTakeoutCall } from "./queries";
import { TakeoutRunPanel } from "./RunPanel";

const TRY = 20;

interface Choice {
	key: keyof TakeoutPlanOptions;
	label: string;
	desc: string;
}

/** The choices of the preview, in the order of owner decision D6: the first five are on, the rest are off until asked for. */
const CHOICES: Choice[] = [
	{
		key: "dates",
		label: "Fix wrong dates",
		desc: "Where iCloud shows another date than the camera or Google gave, and neod is sure or fairly sure which is right.",
	},
	{
		key: "places",
		label: "Add places",
		desc: "Only to photos that have none in iCloud.",
	},
	{
		key: "descriptions",
		label: "Add descriptions",
		desc: "Only to photos that have none in iCloud.",
	},
	{
		key: "favourites",
		label: "Mark Google favourites",
		desc: "In Immich. A favourite is added, never taken away.",
	},
	{
		key: "albums",
		label: "Make Google albums in Immich",
		desc: "neod makes them and marks them, so that taking the repair back removes only those.",
	},
	{
		key: "lowConfidence",
		label: "Also dates that are not sure",
		desc: "They are listed in the preview. Off: they are left alone.",
	},
	{
		key: "preferGoogle",
		label: "Take Google's date where it and the camera differ by over an hour",
		desc: "Off: the camera's date stays.",
	},
	{
		key: "googleOnly",
		label: "Add the photos only Google has to Immich",
		desc: "Linked or copied into a folder of neod's own copy with a description file. Photos in Google's trash are never added.",
	},
];

const REPAIR_KINDS = ["plan", "apply", "undo", "close"] as const;

/** The Repair tab (spec 9 and 11.2): choose, preview, try on 20 photos, apply, take back. Nothing is changed before Apply. */
export function RepairTab({ view }: { view: TakeoutView }) {
	const [options, setOptions] =
		useState<TakeoutPlanOptions>(DEFAULT_PLAN_OPTIONS);
	const plan = useTakeoutCall((o: TakeoutPlanOptions) =>
		trpcClient.backups.takeout.repair.plan.mutate({ options: o }),
	);
	const apply = useTakeoutCall(
		(input: { planId: string; digest: string; first20: boolean }) =>
			trpcClient.backups.takeout.repair.start.mutate(input),
		"Change description files in your iCloud archive and update Immich",
	);
	const undo = useTakeoutCall(
		(applyId: string) =>
			trpcClient.backups.takeout.repair.undo.mutate({ applyId }),
		"Take the repair back",
	);
	const finish = useTakeoutCall(
		(applyId: string) =>
			trpcClient.backups.takeout.repair.undo.mutate({
				applyId,
				withoutImmich: true,
			}),
		"Finish taking the repair back without Immich: what neod set in Immich (favourites, albums, dates) stays there",
	);
	const close = useTakeoutCall(
		(applyId: string) =>
			trpcClient.backups.takeout.repair.undo.mutate({
				applyId,
				close: true,
			}),
		"Close this repair: neod stops trying to take it back. Nothing is changed in your files or in Immich, and what the damaged record lost stays as it is",
	);
	const recheck = useTakeoutCall(
		(applyId: string) =>
			trpcClient.backups.takeout.repair.recheck.mutate({ applyId }),
		"Ask Immich again about the new dates",
	);
	const running = view.active !== null;
	const repairRunning =
		view.active !== null &&
		(REPAIR_KINDS as readonly string[]).includes(view.active.kind);
	const busy = running
		? "Wait until the running job has ended."
		: view.repairBlocked;
	const first = view.applies.length === 0;
	const p = view.plan;
	const problem =
		plan.problem ??
		apply.problem ??
		undo.problem ??
		recheck.problem ??
		finish.problem ??
		close.problem;
	// a repair that is not finished is gone on with by the same button; nothing left means nothing to apply (no empty repair)
	const open = p
		? view.applies.find(
				(a) =>
					a.planId === p.id &&
					!a.undone &&
					(a.state === "running" ||
						a.state === "files" ||
						a.state === "stopped" ||
						a.state === "failed"),
			)
		: undefined;
	const waiting = view.applies.some((a) => a.state === "undoing");
	const tryWhy = waiting
		? "A repair is not taken back completely: finish that first."
		: open && !open.first20
			? "The repair of all photos is not finished: finish it with Apply to all, or take it back."
			: !open && p && p.leftFirst === 0
				? "The first 20 photos of this preview are done."
				: null;
	const allWhy = waiting
		? "A repair is not taken back completely: finish that first."
		: open?.first20
			? "The try on 20 photos is not finished: finish it with Try on 20 photos, or take it back."
			: !open && p && p.left === 0
				? "Everything in this preview is done."
				: null;
	return (
		<div className="stack-16">
			{repairRunning ? (
				<Card title="Working">
					<TakeoutRunPanel />
				</Card>
			) : null}
			{problem ? (
				<Banner kind="error" title="It did not start">
					{problem}
				</Banner>
			) : null}
			{view.planFailed && !running ? (
				<Banner kind="error" title="The preview failed">
					{view.planFailed}
				</Banner>
			) : null}
			{view.repairBlocked ? (
				<Banner kind="warn" title="Not yet">
					{view.repairBlocked}
				</Banner>
			) : null}
			{view.immich.source === "icloud" ? (
				<>
					<p className="bk-help">
						{`The repair also updates Immich (${view.immich.container}), through the connection of the iCloud item.`}
					</p>
					{view.immich.own ? <StoredConnection /> : null}
				</>
			) : (
				<>
					{view.immich.connected ? null : (
						<Banner kind="info" title="Immich is not connected">
							The repair changes the files only. Connect Immich below if it
							should also set favourites and albums and read the new dates now;
							otherwise Immich picks the files up when it scans them.
						</Banner>
					)}
					<ImmichConnect view={view} />
				</>
			)}
			<Card
				title="What to repair"
				subtitle="neod makes a preview first. Only description files that neod owns are written; your photos are never changed."
				actions={
					<Button
						variant="primary"
						icon="eye"
						loading={plan.isPending}
						{...(busy ? { disabledReason: busy } : {})}
						onClick={() => plan.mutate(options)}
					>
						{p ? "Make a new preview" : "Make the preview"}
					</Button>
				}
			>
				<div className="stack-8">
					{CHOICES.map((c) => (
						<Checkbox
							key={c.key}
							label={c.label}
							desc={c.desc}
							checked={options[c.key]}
							onChange={(e) =>
								setOptions({ ...options, [c.key]: e.target.checked })
							}
						/>
					))}
				</div>
			</Card>
			{p ? (
				<PlanPreview
					plan={p}
					actions={
						<>
							<Button
								{...(first ? { variant: "primary" as const } : {})}
								icon="play"
								loading={apply.isPending}
								{...(busy || tryWhy
									? { disabledReason: busy ?? tryWhy ?? "" }
									: {})}
								onClick={() =>
									apply.mutate({
										planId: p.id,
										digest: p.digest,
										first20: true,
									})
								}
							>
								{`Try on ${TRY} photos`}
							</Button>
							<Button
								{...(first ? {} : { variant: "primary" as const })}
								icon="check"
								loading={apply.isPending}
								{...(busy
									? { disabledReason: busy }
									: first
										? {
												disabledReason: `The first repair is a try on ${TRY} photos. Look at the result in Immich, then apply the rest.`,
											}
										: allWhy
											? { disabledReason: allWhy }
											: {})}
								onClick={() =>
									apply.mutate({
										planId: p.id,
										digest: p.digest,
										first20: false,
									})
								}
							>
								Apply to all
							</Button>
						</>
					}
				/>
			) : !running ? (
				<Empty
					icon="eye"
					title="No preview"
					text={
						view.repairBlocked
							? TAKEOUT_ERROR_TEXT.report_unusable
							: "Choose what to repair and make the preview. It lists every photo that would change, and changes nothing."
					}
				/>
			) : null}
			<ApplyHistory
				applies={view.applies}
				busy={busy}
				undoing={undo.isPending}
				onUndo={(id) => undo.mutate(id)}
				finishing={finish.isPending}
				onFinishWithout={(id) => finish.mutate(id)}
				closing={close.isPending}
				onClose={(id) => close.mutate(id)}
				rechecking={recheck.isPending}
				onRecheck={(id) => recheck.mutate(id)}
				immichConnected={view.immich.connected}
			/>
		</div>
	);
}
