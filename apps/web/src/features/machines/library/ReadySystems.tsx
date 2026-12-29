import type { IsoImage } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Field, Select } from "@/components/ui/fields";
import { RetryButton } from "@/components/ui/retry-button";
import { Tile } from "@/components/ui/table";
import { formatBytes } from "@/features/machines/format";
import { boxOfImage } from "@/features/machines/library/image-boxes";
import { ReadyDownload } from "@/features/machines/library/ReadyDownload";
import {
	ageOf,
	makerDay,
	type ReadyFetches,
	systemOf,
	useReadyFetches,
	useReadySystems,
} from "@/features/machines/library/ready";
import type { MachineBoxes } from "@/features/machines/useMachineBoxes";
import type { RouterOutputs } from "@/lib/trpc";

type View = RouterOutputs["iso"]["ready"]["list"][number];

function Row({
	view,
	images,
	fetches,
}: {
	view: View;
	/** The library of the box, for what a build takes. */
	images: readonly IsoImage[];
	fetches: ReadyFetches;
}) {
	const [busy, setBusy] = useState(false);
	const system = systemOf(view.id);
	const jobId = fetches.jobOf(view.id);
	const error = fetches.errorOf(view.id);
	const newest = view.have[0];
	const bytes = images.find((i) => i.name === newest?.name)?.fileBytes;
	return (
		<li className="mch-ready">
			<div className="mch-ready-top">
				<Tile icon="layers" />
				<div className="grow min0">
					<h2>
						{system?.maker ?? view.label} <span>{system?.version}</span>
					</h2>
					<p className="dim t12">
						{bytes !== undefined
							? formatBytes(bytes)
							: system
								? `About ${formatBytes(system.aboutBytes)}`
								: "Size not known yet"}{" "}
						· from {view.host}
					</p>
				</div>
				<div className="mch-ready-act">
					<Button
						size="sm"
						icon="download"
						loading={busy}
						disabled={fetches.isRunning(view.id)}
						aria-label={
							newest ? `Get the newest ${view.label}` : `Download ${view.label}`
						}
						onClick={() => {
							setBusy(true);
							void fetches.start(view.id).finally(() => setBusy(false));
						}}
					>
						{newest ? "Get the newest" : "Download"}
					</Button>
					<Button size="sm" variant="primary" icon="plus" asChild>
						<NavLink
							href={`/machines/new?source=ready&system=${view.id}`}
							aria-label={`Create a machine with ${view.label}`}
						>
							Create a machine
						</NavLink>
					</Button>
				</div>
			</div>
			<ul className="mch-ready-facts">
				<li>
					<Icon name={view.signed ? "shield-check" : "shield"} size="sm" />
					{view.check}
				</li>
				<li>
					<Icon name="calendar" size="sm" />
					{view.listDate
						? `The maker's list is from ${makerDay(view.listDate)} (${ageOf(view.listDate)})`
						: "The maker's list is read when you download it"}
				</li>
				{view.have.map((build) => (
					<li key={build.name}>
						<Icon name="check" size="sm" />
						<span className="min0">
							In the library: <span className="mono">{build.name}</span>
							{build.makerDate
								? `, made on ${makerDay(build.makerDate)}`
								: null}
						</span>
					</li>
				))}
			</ul>
			{error ? (
				<Banner kind="error" title="The download did not start">
					{error}
				</Banner>
			) : null}
			{jobId ? (
				<ReadyDownload
					key={jobId}
					jobId={jobId}
					label={view.label}
					onEnd={() => fetches.ended(jobId)}
				/>
			) : null}
		</li>
	);
}

/** Systems from their makers that start without an installer: how each is checked, how old it is, and getting it. */
export function ReadySystems({
	images,
	boxes,
}: {
	images: readonly IsoImage[];
	boxes: MachineBoxes;
}) {
	const [picked, setPicked] = useState("local");
	// only a box that answers can take one, and what it can run is its own
	const takers = boxes.multi
		? boxes.boxes.filter((b) => b.id === "local" || b.link === "online")
		: [];
	const box =
		picked !== "local" && takers.some((b) => b.id === picked)
			? picked
			: undefined;
	const systems = useReadySystems(box);
	const fetches = useReadyFetches(box);
	return (
		<Card
			title="Ready systems"
			subtitle="Systems from their makers that start without an installer. neod gives them a name, a user and your key."
		>
			<div className="stack-16">
				{boxes.multi ? (
					<Field label="For the library of" htmlFor="ready-box">
						<Select
							id="ready-box"
							value={box ?? "local"}
							onChange={(event) => setPicked(event.target.value)}
							options={takers.map((b) => ({ value: b.id, label: b.name }))}
						/>
					</Field>
				) : null}
				{systems.isError ? (
					<Banner
						kind="error"
						title="Could not load the ready systems"
						action={
							<RetryButton
								loading={systems.isFetching}
								onClick={() => void systems.refetch()}
							/>
						}
					>
						{systems.error.message}
					</Banner>
				) : systems.isPending ? (
					<Skeleton kind="rows" lines={4} />
				) : systems.data.length === 0 ? (
					<Empty
						icon="layers"
						title="No ready systems for this processor"
						text="They are offered for x86_64 and aarch64. Machines can still be installed from an ISO file."
					/>
				) : (
					<>
						<ul className="mch-ready-list" aria-label="Ready systems">
							{systems.data.map((view) => (
								<Row
									key={`${box ?? "local"}/${view.id}`}
									view={view}
									images={images.filter(
										(i) => boxOfImage(i) === (box ?? "local"),
									)}
									fetches={fetches}
								/>
							))}
						</ul>
						<p className="help">
							neod asks a maker's server only when you press Download, and gets
							the newest build then. Older builds stay in Disk images until you
							delete them.
						</p>
					</>
				)}
			</div>
		</Card>
	);
}
