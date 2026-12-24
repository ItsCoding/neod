import type { VolumeGroup, VolumePlace } from "@neo/shared";
import clsx from "clsx";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatVolumeSize, stackHref } from "@/features/docker/format";
import { formatDate } from "@/lib/format";
import { useHostInfo } from "@/lib/host";
import { PlaceBanner } from "../parts/PlaceBanner";
import { SortHead, useSort, VolumeFrame } from "./frame";
import { useVolumeSizes } from "./queries";
import { GROUP_ICONS, volumeCount } from "./VolumesNav";

const TITLES: Record<VolumeGroup["kind"], (name: string) => string> = {
	stack: (name) => `Stack ${name}`,
	project: (name) => `Project ${name}`,
	container: (name) => `Container ${name}`,
	unused: () => "No container uses these",
};

/** The way to the app a volume belongs to. */
export function OwnerButton({
	kind,
	name,
}: Pick<VolumeGroup, "kind" | "name">) {
	const go = useGo();
	if (kind === "unused") return null;
	return (
		<Button
			size="sm"
			icon="external-link"
			onClick={() =>
				go(kind === "stack" ? stackHref(name) : "/docker/containers")
			}
		>
			{kind === "stack" ? "Open the stack" : "Open containers"}
		</Button>
	);
}

// "Not running" only where nothing on the volume runs: another app may use the volume of a stopped one
const usedBy = (place: VolumePlace) =>
	place.idle && !place.usedBy.some((u) => u.running)
		? "Not running"
		: place.usedBy.map((u) => `${u.container} · ${u.target}`).join(", ");

function Badges({ place }: { place: VolumePlace }) {
	const badge = (text: string, kind: "warn" | "outline" = "outline") => (
		<Badge kind={kind} sq className="fb-badge">
			{text}
		</Badge>
	);
	if (place.database) return badge("Database, running", "warn");
	// why it is closed stands next to it
	if (place.folderKind === "nas") return badge("On the NAS");
	if (place.folderKind === "host") return badge("Folder on this server");
	return place.owner ? null : badge("Not used");
}

/** The volumes of one app. A row opens the volume, or the folder it is, or says why it is not opened. */
export function VolumeGroupView({
	group,
	onOpen,
	onVolumes,
	onBack,
	onRefresh,
}: {
	group: VolumeGroup;
	onOpen: (place: VolumePlace) => void;
	onVolumes: () => void;
	onBack: () => void;
	onRefresh: () => void;
}) {
	const sizes = useVolumeSizes();
	const timeZone = useHostInfo().data?.timeZone;
	const { sort, by } = useSort<"name" | "size" | "used">("name");
	// Docker says nothing true about the size of a share
	const sizeOf = (place: VolumePlace) =>
		place.folderKind === "nas" ? null : (sizes.get(place.name) ?? null);
	const sign = sort.dir === "asc" ? 1 : -1;
	// the group comes sorted by name
	const rows = [...group.volumes].sort(
		(a, b) =>
			sign *
			(sort.key === "size"
				? (sizeOf(a) ?? -1) - (sizeOf(b) ?? -1)
				: sort.key === "used"
					? usedBy(a).localeCompare(usedBy(b))
					: 0),
	);
	if (sort.key === "name" && sign < 0) rows.reverse();
	const title = TITLES[group.kind](group.name);
	return (
		<VolumeFrame
			banner={
				<PlaceBanner
					label={title}
					mark={
						<Icon name={GROUP_ICONS[group.kind]} className="fb-remote-ico" />
					}
					name={title}
					line={volumeCount(group.volumes.length)}
				>
					<OwnerButton kind={group.kind} name={group.name} />
					<Button size="sm" icon="arrow-left" onClick={onBack}>
						Back to your files
					</Button>
				</PlaceBanner>
			}
			crumbs={{
				path: "/",
				root: "/",
				rootLabel: group.name,
				before: [{ label: "Volumes", onClick: onVolumes }],
				onOpen: () => {},
			}}
			onRefresh={onRefresh}
		>
			{group.kind === "unused" ? (
				<p className="fg-hint">
					Kept by Docker, used by no app. Delete them in Docker › Volumes.
				</p>
			) : null}
			<div className="fb-scroll">
				<table className="fb-table">
					<thead>
						<tr>
							<SortHead
								column="name"
								label="Name"
								className="c-name"
								sort={sort}
								onSort={by}
							/>
							<SortHead
								column="size"
								label="Size"
								className="c-size"
								sort={sort}
								onSort={by}
							/>
							<SortHead
								column="used"
								label="Used by"
								className="c-time"
								sort={sort}
								onSort={by}
							/>
						</tr>
					</thead>
					<tbody>
						{rows.map((place) => {
							const size = sizeOf(place);
							return (
								<tr
									key={place.name}
									className={clsx(place.closed && "fg-offrow")}
									onClick={place.closed ? undefined : () => onOpen(place)}
								>
									<td className="c-name">
										<div className="fb-cell">
											<Icon name="database" size="sm" />
											{place.closed ? (
												<span className="fb-name">{place.label}</span>
											) : (
												<button type="button" className="fg-open fb-name">
													{place.label}
												</button>
											)}
											<Badges place={place} />
											{place.closed ? (
												<span className="fb-link fg-why" title={place.closed}>
													{place.closed}
												</span>
											) : place.unnamed &&
												!place.owner &&
												place.createdAt !== null ? (
												<span className="fb-link">
													{formatDate(place.createdAt, timeZone)}
												</span>
											) : null}
										</div>
									</td>
									<td className="c-size">
										{size === null ? "—" : formatVolumeSize(size)}
									</td>
									<td className="c-time">{usedBy(place)}</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			</div>
		</VolumeFrame>
	);
}
