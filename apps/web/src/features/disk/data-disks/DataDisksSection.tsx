import {
	type DataDiskView,
	type DataSlot,
	type Drive,
	dataDiskByHand,
	dataDiskPath,
	type ListedDrive,
} from "@neo/shared";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { SectionHead } from "@/components/ui/page-header";
import { errorText } from "@/features/settings/format";
import { trpcClient } from "@/lib/trpc";
import { useDriveBlocked } from "../drives/actions";
import type { CardHealth } from "../drives/DriveCard";
import "./data-disks.css";
import { DataDiskCard } from "./DataDiskCard";
import { ActionFailed, TakeOffDialog } from "./dialogs";
import { useDataDisks, useDataDiskUses, useRefreshDataDisks } from "./queries";

/** The drives that have a card as a data disk, so that they get none as a plain drive. */
export function useDataDriveIds(): ReadonlySet<string> {
	const disks = useDataDisks().data?.disks ?? [];
	return new Set(disks.flatMap((d) => (d.driveId ? [d.driveId] : [])));
}

/** A place this system connects a disk at that neod has no record of, or whose unit it cannot read. */
function UnknownCard({
	slot,
	takeBack,
	readable,
}: {
	slot: DataSlot;
	takeBack: boolean;
	readable: boolean;
}) {
	const blocked = useDriveBlocked();
	const refresh = useRefreshDataDisks();
	const [clearing, setClearing] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const off = { disabled: busy, disabledReason: blocked ?? undefined };
	const back = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await trpcClient.disk.data.adopt.mutate({ slot });
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			await refresh();
			setBusy(false);
		}
	};
	return (
		<Card
			title="A disk neod has no record of"
			subtitle={dataDiskPath(slot)}
			tone="bad"
		>
			<div className="dsk-drive">
				<p className="ddk-lead">
					{!readable
						? dataDiskByHand(slot)
						: takeBack
							? "This server connects a disk here that is not on neod's list, and it looks like one of neod's own. Take it back to use it again with everything on it."
							: "This server is set up to connect a disk here that is not on neod's list. neod cannot tell that it is one of its own."}
				</p>
				{error ? <ActionFailed text={error} /> : null}
				{readable ? (
					<div className="dsk-actions row g8 wrap-f">
						{takeBack ? (
							<Button
								variant="primary"
								{...off}
								loading={busy}
								onClick={() => void back()}
							>
								Take it back
							</Button>
						) : null}
						<Button {...off} onClick={() => setClearing(true)}>
							Take it off
						</Button>
					</div>
				) : null}
			</div>
			{clearing ? (
				<TakeOffDialog
					slot={slot}
					name="this disk"
					onClose={() => setClearing(false)}
					onDone={refresh}
				/>
			) : null}
		</Card>
	);
}

/** The data disks of this server, above its drives. Nothing on a server without one. */
export function DataDisksSection({
	drives,
	healthOf,
	onSetUp,
}: {
	drives: readonly ListedDrive[];
	healthOf: (drive: ListedDrive) => CardHealth | undefined;
	/** Carries on the set up of a disk that was cut off. */
	onSetUp: (drive: Drive, unfinished: DataDiskView) => void;
}) {
	const { data, error } = useDataDisks();
	const uses = useDataDiskUses((data?.disks.length ?? 0) > 0).data;
	if (!data)
		return error ? (
			<Banner kind="error" title="Could not read the data disks">
				{errorText(error)}
			</Banner>
		) : null;
	const unknown = [
		...data.leftovers.map((l) => ({ ...l, readable: true })),
		...data.unreadable.map((slot) => ({
			slot,
			takeBack: false,
			readable: false,
		})),
	];
	const count = data.disks.length + unknown.length;
	if (count === 0) return null;
	const driveOf = (disk: DataDiskView) =>
		drives.find((d) => d.id === disk.driveId);
	return (
		<section aria-label="Data disks">
			<SectionHead title="Data disks" count={count} />
			<ul className="dsk-fs" aria-label="Data disks">
				{data.disks.map((disk) => {
					const drive = driveOf(disk);
					return (
						<li key={disk.slot}>
							<DataDiskCard
								disk={disk}
								drive={drive}
								users={uses?.find((u) => u.slot === disk.slot)?.users}
								health={drive ? healthOf(drive) : undefined}
								onSetUp={() => drive && onSetUp(drive, disk)}
							/>
						</li>
					);
				})}
				{unknown.map((place) => (
					<li key={place.slot}>
						<UnknownCard {...place} />
					</li>
				))}
			</ul>
		</section>
	);
}
