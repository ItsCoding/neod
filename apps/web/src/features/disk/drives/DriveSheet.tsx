import { type DriveHealthView, diskUseHref } from "@neo/shared";
import { type MouseEvent, useState } from "react";
import { Icon } from "@/components/icons";
import { isPlainClick, NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Kv } from "@/components/ui/kv";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { useHostInfo } from "@/lib/host";
import { DayBars } from "./DayBars";
import { busLabel } from "./format";
import { driveFacts, whenText } from "./health-format";
import {
	BackUpLink,
	DriveTiles,
	type HealthBox,
	HealthChip,
	WhyLine,
} from "./health-parts";
import { useCheckDrive, useDriveValues } from "./health-queries";

/** "All values from the drive": the raw table, asked for when it is opened. */
function AllValues({ view }: { view: DriveHealthView }) {
	const [open, setOpen] = useState(false);
	const values = useDriveValues(view, open);
	return (
		<details
			className="drv-all"
			onToggle={(event) => setOpen(event.currentTarget.open)}
		>
			<summary>All values from the drive</summary>
			{!open ? null : values.isPending ? (
				<Skeleton kind="rows" lines={3} />
			) : values.isError ? (
				<p className="drv-note">{errorText(values.error)}</p>
			) : (
				<table className="tbl compact" aria-label="All values from the drive">
					<thead>
						<tr>
							<th scope="col">Name</th>
							<th scope="col" className="r">
								Value
							</th>
						</tr>
					</thead>
					<tbody>
						{values.data.values.map((v, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: a drive may name two values alike
							<tr key={`${v.name}-${i}`}>
								<td className="mono">{v.name}</td>
								<td className="r num">{v.value}</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
		</details>
	);
}

/** When the drive was last read, or asked. */
function readLine(
	view: DriveHealthView,
	away: boolean,
	timeZone: string | undefined,
): string {
	if (view.health !== "nodata" && view.readAt !== null)
		return `${away ? "Last read" : "Read"} ${whenText(view.readAt, timeZone)}`;
	return view.checkedAt === null
		? "Not read yet"
		: `Checked ${whenText(view.checkedAt, timeZone)}`;
}

/** One drive, opened: a panel on the desktop, a bottom sheet on the phone. */
export function DriveSheet({
	view,
	box,
	onClose,
	onRating,
	onLeave,
}: {
	view: DriveHealthView;
	box: HealthBox;
	onClose: () => void;
	onRating: () => void;
	/** A link of the sheet leads to another app. */
	onLeave: () => void;
}) {
	const toast = useToast();
	const features = useFeatures();
	const check = useCheckDrive();
	const timeZone = useHostInfo().data?.timeZone;
	const away = box.away !== null;
	const facts = driveFacts(view, timeZone);
	// a link opened in another tab or window leaves this one where it is
	const leaving = (event: MouseEvent) => {
		if (isPlainClick(event)) onLeave();
	};
	const offline = `${box.name} is ${box.away?.why === "updating" ? "being updated" : "offline"}`;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			drawer
			title={view.title}
			subtitle={`${view.device} · ${busLabel(view.bus)} · ${box.name}`}
			footer={
				<>
					<span className="grow-l">{readLine(view, away, timeZone)}</span>
					<Button
						icon="refresh"
						loading={check.isPending}
						disabled={away}
						title={away ? `${offline}.` : undefined}
						onClick={() =>
							check.mutate(
								{ box: view.box, key: view.key },
								{
									onError: (error) =>
										toast.error("Could not check the drive", error),
								},
							)
						}
					>
						Check now
					</Button>
				</>
			}
		>
			<div className="drv-sheet">
				<div className="drv-state">
					<HealthChip health={view.health} old={away} />
					{view.health === "failing" ? null : <span>{view.text}</span>}
				</div>
				{view.health === "failing" ? (
					<Banner
						kind="error"
						title="Copy your files off this drive now"
						action={<BackUpLink onClick={leaving} />}
					>
						It can stop at any time. Then replace it.
					</Banner>
				) : null}
				{away ? (
					<Banner kind="warn" title={offline}>
						These values are not current.
					</Banner>
				) : null}
				<DriveTiles view={view} box={box} />
				<WhyLine view={view} box={box} onRating={onRating} change />
				<DayBars days={view.days} away={away} />
				{features?.includes("activity") ? (
					<NavLink
						className="drv-go"
						href={diskUseHref(view.box, "30")}
						onClick={leaving}
					>
						<Icon name="activity" size="sm" />
						<span>
							<b>See which apps write</b>
							<em>{`Activity, Disk use: all drives of ${box.name}`}</em>
						</span>
						<Icon name="chevron-right" size="sm" />
					</NavLink>
				) : null}
				{facts.length > 0 ? (
					<>
						<h3 className="drv-h3">From the drive</h3>
						<Kv compact items={facts} />
						<AllValues view={view} />
					</>
				) : null}
			</div>
		</Dialog>
	);
}
