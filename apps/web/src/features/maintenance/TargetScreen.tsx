import { kernelsBeside, type OverviewRow } from "@neo/shared";
import { type ReactNode, useRef } from "react";
import type { IconName } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Status } from "@/components/ui/status-dot";
import { Tile } from "@/components/ui/table";
import { HeroCard, type HeroFact } from "@/features/native/HeroCard";
import { useScreen } from "@/features/native/ScreenChrome";
import { errorText, timeAgo } from "@/features/settings/format";
import { useAptStatus } from "@/features/settings/updates/queries";
import { useFeatures } from "@/lib/features";
import { riskWords } from "./changelogs/labels";
import { useGroupOf } from "./changelogs/queries";
import {
	ageText,
	dotOf,
	EXPOSURE_LABEL,
	KIND_LABEL,
	spanText,
	stateWords,
	targetName,
} from "./labels";
import { MaintenanceOff } from "./MaintenancePage";
import { useOverview } from "./queries";
import { type DetailFrame, TargetDetail } from "./TargetDetail";
import { rowId } from "./target-id";
import "./maintenance.css";

const KIND_ICON: Record<OverviewRow["kind"], IconName> = {
	host: "server",
	vm: "monitor",
	image: "layers",
	neo: "rocket",
};

const shortDigest = (d: string | null) =>
	d ? d.replace("sha256:", "").slice(0, 12) : "unknown";

/**
 * The key facts under the name of a VM, an image or neo: what is waiting and when it was looked at. How far the target
 * reaches is a chip of its own. The host's come from the apt status (`HostHero`).
 */
function plainFacts(row: OverviewRow): HeroFact[] {
	if (row.kind === "vm") {
		if (row.state === "not-covered")
			return [{ label: "Why", value: row.reason ?? "unknown" }];
		const packages = Array.isArray(row.updates) ? row.updates : [];
		return [
			{ label: "Updates", value: packages.length },
			{ label: "Security", value: packages.filter((p) => p.security).length },
			{
				label: "Package lists",
				value:
					row.listsAgeMs != null
						? `${spanText(row.listsAgeMs)} old`
						: "unknown",
			},
			...(row.dataAt ? [{ label: "Checked", value: ageText(row.dataAt) }] : []),
		];
	}
	if (row.kind === "image") {
		const view =
			row.updates && !Array.isArray(row.updates) ? row.updates : null;
		if (!view || row.state === "failed") return [];
		return [
			{
				label: "Used by",
				value: view.usedBy.length > 0 ? view.usedBy.join(", ") : "no stack",
			},
			{ label: "Containers", value: view.containers },
			{ label: "Local", value: shortDigest(view.localDigest) },
			...(view.checkedAt
				? [{ label: "Found", value: timeAgo(view.checkedAt) }]
				: []),
		];
	}
	return [];
}

/** The host's facts: its packages and the waiting reboot come from the apt status, which its body reads as well (one request). */
function HostHero({
	row,
	actions,
}: {
	row: OverviewRow;
	actions: ReactNode | null;
}) {
	const apt = useAptStatus();
	const packages = apt.data?.lastCheck?.packages ?? [];
	// a security kernel is only kept back, so it is in none of the packages (but one that is updated in place)
	const kernels = kernelsBeside(packages, apt.data?.lastCheck?.kernels).length;
	return (
		<HeroOf
			row={row}
			actions={actions}
			facts={[
				{ label: "Updates", value: packages.length + kernels },
				{
					label: "Security",
					value: packages.filter((p) => p.security).length + kernels,
				},
				{
					label: "Reboot",
					value: apt.data?.kernelHold
						? apt.data.kernelHold.why === "incomplete"
							? "do not reboot"
							: "held"
						: apt.data?.reboot.required
							? "waiting"
							: "none",
				},
				{
					label: "Checked",
					value: apt.data?.lastCheck
						? ageText(apt.data.lastCheck.checkedAt)
						: "never",
				},
			]}
		/>
	);
}

/** The top of a target's screen: kind, name, state, exposure and the changelog chip, the summary, the facts and the actions. */
function TargetHero({
	row,
	actions,
}: {
	row: OverviewRow;
	actions: ReactNode | null;
}) {
	return row.kind === "host" ? (
		<HostHero row={row} actions={actions} />
	) : (
		<HeroOf row={row} actions={actions} facts={plainFacts(row)} />
	);
}

function HeroOf({
	row,
	actions,
	facts,
}: {
	row: OverviewRow;
	actions: ReactNode | null;
	facts: HeroFact[];
}) {
	const exposure = row.exposure ? EXPOSURE_LABEL[row.exposure] : null;
	const verdict = useGroupOf(row.kind, row.ref).group?.current;
	const risky =
		verdict && (verdict.risk === "high" || verdict.risk === "medium")
			? verdict.risk
			: null;
	return (
		<HeroCard
			back={{ label: "Overview", href: "/maintenance" }}
			tile={<Tile icon={KIND_ICON[row.kind]} lg />}
			title={targetName(row)}
			badges={
				<>
					<Badge kind="outline" sq>
						{KIND_LABEL[row.kind]}
					</Badge>
					<Status kind={dotOf(row)}>{stateWords(row)}</Status>
					{exposure ? <Badge kind="outline">{exposure}</Badge> : null}
					{risky ? (
						<Badge kind={risky === "high" ? "error" : "warn"}>
							Changelog: {riskWords(risky)}
						</Badge>
					) : null}
				</>
			}
			sub={row.summary}
			facts={facts}
			actions={actions}
		/>
	);
}

/** On a target's own screen the actions are the hero's; the rest of the detail is the screen's body. */
const heroFrame =
	(row: OverviewRow): DetailFrame =>
	({ verdict, before, actions, after }) => (
		<>
			<TargetHero row={row} actions={actions} />
			<div className="mx-detail">
				{verdict}
				{before}
				{after}
			</div>
		</>
	);

/**
 * `/maintenance/targets/<id>`: one target as a screen of the Maintenance app (native UI 9.8). It is the detail that opens
 * under a row in the classic layout, with its header as a hero card and its actions in the hero.
 */
export function TargetScreen({ id }: { id: string }) {
	const features = useFeatures();
	const overview = useOverview(false);
	const row = overview.data?.find((r) => rowId(r) === id);
	// a target that was here and left the overview was brought up to date (an update ended), it is not a wrong link
	const seen = useRef<string | null>(null);
	if (row) seen.current = id;
	useScreen({ title: row ? targetName(row) : "Maintenance" });
	if (features && !features.includes("updates")) return <MaintenanceOff />;
	if (overview.isError)
		return (
			<Banner kind="error" title="Could not load the overview">
				{errorText(overview.error)}
			</Banner>
		);
	if (!overview.data) return <Skeleton lines={4} />;
	if (!row && seen.current === id)
		return (
			<Empty
				icon="shield-check"
				title="Up to date"
				text="Nothing is waiting here any more."
				actions={
					<NavLink className="btn btn-primary" href="/maintenance">
						Overview
					</NavLink>
				}
			/>
		);
	if (!row)
		return (
			<Empty
				icon="shield-check"
				title={`No target called “${id.slice(id.indexOf(":") + 1)}”`}
				text="It may be gone from the overview, or the link is old."
				actions={
					<NavLink className="btn btn-primary" href="/maintenance">
						Overview
					</NavLink>
				}
			/>
		);
	return (
		<div className="mx">
			<TargetDetail row={row} frame={heroFrame(row)} />
		</div>
	);
}
