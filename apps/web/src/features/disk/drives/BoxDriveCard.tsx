import type { DriveHealthView } from "@neo/shared";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { formatSize } from "../format";
import { busLabel } from "./format";
import {
	DriveTiles,
	type HealthBox,
	HealthChip,
	HealthNotice,
	WhyLine,
} from "./health-parts";

/**
 * A drive of another computer: its health and how it is divided, as the server keeps it (no serial number, no mount points).
 * Nothing about it is changed from here.
 */
export function BoxDriveCard({
	view,
	box,
	onDetails,
	onRating,
}: {
	view: DriveHealthView;
	box: HealthBox;
	onDetails: () => void;
	onRating: () => void;
}) {
	return (
		<Card
			title={view.title}
			subtitle={`${view.device} · ${busLabel(view.bus)} · ${formatSize(view.sizeBytes)}`}
			{...(view.health === "failing" ? { tone: "bad" as const } : {})}
			actions={
				<div className="drv-chips">
					<HealthChip health={view.health} old={box.away !== null} />
					{view.removable ? <Badge kind="outline">Removable</Badge> : null}
					{view.unused ? <Badge kind="outline">Not in use</Badge> : null}
				</div>
			}
		>
			<div className="dsk-drive">
				<HealthNotice view={view} explained={box.noTool} />
				<DriveTiles view={view} box={box} chart />
				<WhyLine view={view} box={box} onRating={onRating} />
				<p className={view.lockedReason === null ? "dsk-lock dim" : "dsk-lock"}>
					<Icon
						name={view.lockedReason === null ? "unlock" : "lock"}
						size="sm"
					/>
					<span>{`${view.lockedReason ?? "Can be changed"}. Changes are made on ${box.name} itself.`}</span>
				</p>
				{view.sizeBytes > 0 ? (
					<div
						className="dsk-bar"
						role="img"
						aria-label={`${view.title}: ${view.parts.map((p) => `${p.name} ${formatSize(p.sizeBytes)}`).join(", ") || "no partition"}`}
					>
						{view.parts.map((p, i) => (
							<i
								key={p.name}
								className={`dsk-c${i % 8}`}
								style={{ flexGrow: p.sizeBytes, flexBasis: 0 }}
								title={`${p.name} · ${formatSize(p.sizeBytes)}${p.fsType ? ` · ${p.fsType}` : ""}`}
							/>
						))}
					</div>
				) : null}
				<div className="dsk-actions row g8 wrap-f">
					<Button icon="activity" aria-haspopup="dialog" onClick={onDetails}>
						Health details
					</Button>
				</div>
			</div>
		</Card>
	);
}
