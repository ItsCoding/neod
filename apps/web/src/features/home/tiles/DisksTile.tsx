import type { Filesystem } from "@neo/shared";
import { Skeleton } from "@/components/ui/empty";
import { fromOutside } from "@/features/activity/box-context";
import { useFilesystems } from "@/features/disk/queries";
import { formatBytes } from "@/features/machines/format";
import { RowLink, TileHead } from "./parts";
import type { TileDef } from "./registry";

/** This server's disks, whichever computer the Disk app showed last. */
const DISK = fromOutside("/disk");

/** "/" is the system, "/srv/data" is data: the last part of the mount point, capitalised. */
export function mountLabel(fs: Filesystem): string {
	if (fs.mount === "/") return "System";
	const last = fs.mount.split("/").filter(Boolean).at(-1) ?? fs.mount;
	return last.charAt(0).toUpperCase() + last.slice(1);
}

/** Amber from 80 %, red from 92 %. */
const levelOf = (percent: number) =>
	percent >= 92 ? "bad" : percent >= 80 ? "warn" : "ok";

function Group({
	title,
	rows,
	href,
	limit,
}: {
	title: string;
	rows: Filesystem[];
	href: string;
	limit: number;
}) {
	return (
		<section className="hm-group" aria-label={title}>
			<h4>{title}</h4>
			<ul className="hm-list">
				{rows.slice(0, limit).map((fs) => (
					<li key={fs.mount}>
						<RowLink href={href} className="hm-disk">
							<span className="hm-rn">{mountLabel(fs)}</span>
							<span
								className="hm-bar"
								role="img"
								aria-label={`${mountLabel(fs)} ${Math.round(fs.usedPercent)} % used`}
							>
								<i
									data-level={levelOf(fs.usedPercent)}
									style={{ width: `${Math.min(100, fs.usedPercent)}%` }}
								/>
							</span>
							<span className="hm-rs">
								{formatBytes(fs.usedBytes)} / {formatBytes(fs.sizeBytes)}
							</span>
						</RowLink>
					</li>
				))}
			</ul>
		</section>
	);
}

function DisksBody({ size }: { size: string }) {
	const query = useFilesystems();
	if (!query.data)
		return (
			<div className="hm-body" aria-busy={query.isPending || undefined}>
				<TileHead icon="hard-drive" title="Disks" />
				{query.isError ? (
					<p className="hm-empty">The disks could not be read.</p>
				) : (
					<Skeleton lines={3} />
				)}
			</div>
		);
	const local = query.data.filter((f) => f.kind === "local");
	const nas = query.data.filter((f) => f.kind === "nas");
	const limit = size === "2x1" ? 3 : 8;
	const free = nas.reduce((sum, f) => sum + f.freeBytes, 0);
	return (
		<div className="hm-body">
			<TileHead
				icon="hard-drive"
				title="Disks"
				aside={`${local.length} file system${local.length === 1 ? "" : "s"}${nas.length > 0 ? ` · ${nas.length} share${nas.length === 1 ? "" : "s"}` : ""}`}
			/>
			<div className="hm-cols">
				<Group title="Local" rows={local} href={DISK} limit={limit} />
				{nas.length > 0 ? (
					<div>
						<Group
							title="NAS shares"
							rows={nas}
							href="/disk/nas"
							limit={limit}
						/>
						<p className="hm-more">{formatBytes(free)} free in total</p>
					</div>
				) : null}
			</div>
		</div>
	);
}

export const disksTile: TileDef = {
	kind: "disks",
	title: "Disks",
	blurb: "Every local file system and NAS share with how full it is.",
	icon: "hard-drive",
	sizes: ["2x1", "2x2", "row"],
	defaultSize: "2x1",
	component: ({ size }) => <DisksBody size={size} />,
	open: () => DISK,
};
