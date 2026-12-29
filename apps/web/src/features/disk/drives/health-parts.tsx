import {
	BOX_AWAY_WORDS,
	DRIVE_HEALTH_LABEL,
	type DriveHealth,
	type DriveHealthList,
	type DriveHealthView,
	formatWritten,
	LIFE_SHORT_DAYS,
	type LifeEstimateKind,
	lifeValue,
} from "@neo/shared";
import clsx from "clsx";
import type { MouseEvent, ReactNode } from "react";
import { NavLink } from "@/components/shell/nav";
import { Badge, type BadgeKind } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Progress } from "@/components/ui/progress";
import { useHostInfo } from "@/lib/host";
import {
	aboutWritten,
	dateText,
	dayWords,
	perDayText,
	whenText,
	writtenText,
} from "./health-format";

/** A computer as the health list names it. */
export type HealthBox = DriveHealthList["boxes"][number];

const CHIP: Record<DriveHealth, BadgeKind> = {
	healthy: "success",
	warning: "warn",
	failing: "error",
	asleep: "neutral",
	nodata: "neutral",
};

/** `old`: the box is away, so this is what was last read. */
export function HealthChip({
	health,
	old,
}: {
	health: DriveHealth;
	old: boolean;
}) {
	const stale = old && health !== "nodata";
	return (
		<Badge kind={stale ? "neutral" : CHIP[health]} dot>
			{`${DRIVE_HEALTH_LABEL[health]}${stale ? " when last read" : ""}`}
		</Badge>
	);
}

/** To Backups: neod does not copy a whole drive itself. */
export function BackUpLink({
	onClick,
}: {
	onClick?: (event: MouseEvent) => void;
}) {
	return (
		<NavLink
			className="btn btn-secondary btn-sm"
			href="/backups"
			onClick={onClick}
		>
			Back it up now
		</NavLink>
	);
}

const FAILING_PREFIX = "This drive is failing: ";

/** The server's sentence as the banner's text, without the words the banner's title already says. */
function failingText(text: string): string {
	if (!text.startsWith(FAILING_PREFIX)) return text;
	const rest = text.slice(FAILING_PREFIX.length);
	return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/**
 * What stands above the tiles of a card: the alert of a failing drive, the warning, or why there is no health data.
 * `explained`: the box's own banner says that already.
 */
export function HealthNotice({
	view,
	explained,
}: {
	view: DriveHealthView;
	explained: boolean;
}) {
	const timeZone = useHostInfo().data?.timeZone;
	if (view.health === "failing")
		return (
			<Banner
				kind="error"
				title="This drive is failing"
				action={<BackUpLink />}
			>
				{failingText(view.text)}
			</Banner>
		);
	if (view.health === "warning")
		return <Banner kind="warn">{view.text}</Banner>;
	if (view.health === "asleep")
		return (
			<p className="drv-note">
				{view.readAt === null
					? view.text
					: `Asleep, last read ${whenText(view.readAt, timeZone).replace(/^on /, "")}. neod does not wake it.`}
			</p>
		);
	if (view.health === "nodata" && !explained)
		return (
			<p className="drv-note">{`${view.text} neod still counts what is written to it.`}</p>
		);
	return null;
}

/** The small chart of a card: a bar a day, a dash for a day that was not counted. */
function Sparkline({ view }: { view: DriveHealthView }) {
	const max = Math.max(1, ...view.days.map((d) => d.writtenBytes ?? 0));
	const counted = view.days.slice(0, -1).filter((d) => d.writtenBytes !== null);
	const label = `Written per day over the last 30 days${
		counted.length < view.days.length - 1
			? `, only ${counted.length} days counted so far`
			: ""
	}: highest ${formatWritten(max === 1 ? 0 : max)}.`;
	return (
		<span className="drv-spark" role="img" aria-label={label}>
			{view.days.map((d, i) =>
				d.writtenBytes === null ? (
					<i
						key={d.day}
						className="none"
						title={`${dayWords(d.day)}: ${writtenText(d)}`}
					/>
				) : (
					<i
						key={d.day}
						className={i === view.days.length - 1 ? "today" : undefined}
						style={{
							height: `${d.writtenBytes ? Math.max(8, (d.writtenBytes / max) * 100) : 0}%`,
						}}
					/>
				),
			)}
		</span>
	);
}

function Tile({
	label,
	value,
	none,
	warn,
	children,
}: {
	label: string;
	value: ReactNode;
	/** The value says that there is none. */
	none?: boolean;
	warn?: boolean;
	children?: ReactNode;
}) {
	return (
		<div>
			<dt>{label}</dt>
			<dd className={clsx(none && "drv-none", warn && "drv-warnt")}>{value}</dd>
			{children ? <dd className="x">{children}</dd> : null}
		</div>
	);
}

/** Wear, total written, written per day, time left, temperature. */
export function DriveTiles({
	view,
	box,
	chart,
}: {
	view: DriveHealthView;
	box: HealthBox;
	/** The small chart under "Written per day" (the sheet has the large one). */
	chart?: boolean;
}) {
	const wear = view.facts?.wearPercent ?? null;
	const temperature = view.facts?.temperatureC ?? null;
	const away = box.away;
	const perDay = perDayText(view);
	const timeZone = useHostInfo().data?.timeZone;
	const { estimate } = view;
	// a drive that sleeps, could not be read or was not asked since neod started keeps its last values: its temperature is not
	// the one of now
	const readAt = view.state === "ok" ? null : view.readAt;
	return (
		<dl className="drv-tiles">
			<Tile
				label="Wear"
				none={wear === null}
				value={
					wear === null ? (
						"Not reported"
					) : (
						<>
							{wear} % <small>used</small>
						</>
					)
				}
			>
				{wear === null ? null : (
					<Progress
						thin
						value={Math.max(wear, 1)}
						ariaLabel="Wear"
						kind={wear >= 90 ? "bad" : wear >= 60 ? "warn" : undefined}
					/>
				)}
			</Tile>
			{view.totalBytes !== null ? (
				<Tile label="Total written" value={formatWritten(view.totalBytes)}>
					<em>the drive's own count</em>
				</Tile>
			) : (
				<Tile
					label={
						view.countedSince === null
							? "Written"
							: `Written since ${dateText(view.countedSince, timeZone)}`
					}
					none={view.countedSince === null}
					value={
						view.countedSince === null
							? "Not counted yet"
							: view.ownBytes > 0
								? aboutWritten(view.ownBytes)
								: "Nothing"
					}
				>
					<em>neod's own count</em>
				</Tile>
			)}
			<Tile
				label="Written per day"
				none={perDay === null}
				value={perDay ?? "Not yet"}
			>
				{chart || perDay !== null ? (
					<>
						{chart ? <Sparkline view={view} /> : null}
						{perDay === null ? null : (
							<em>{`average of ${view.fullDays} ${view.fullDays === 1 ? "day" : "days"}`}</em>
						)}
					</>
				) : null}
			</Tile>
			<Tile
				label="Time left"
				none={estimate.days === null}
				warn={estimate.days !== null && estimate.days < LIFE_SHORT_DAYS}
				value={lifeValue(estimate)}
			>
				{estimate.days === null ? null : <em>at this rate</em>}
			</Tile>
			<Tile
				label="Temperature"
				none={away !== null || readAt !== null || temperature === null}
				value={
					away !== null || readAt !== null
						? "Unknown"
						: temperature === null
							? "Not reported"
							: `${temperature} °C`
				}
			>
				{away !== null ? (
					<em>
						{away.why === "offline"
							? "the box is off"
							: `the box is ${BOX_AWAY_WORDS[away.why]}`}
					</em>
				) : readAt !== null ? (
					<em>{`last read ${whenText(readAt, timeZone).replace(/^on /, "")}`}</em>
				) : null}
			</Tile>
		</dl>
	);
}

/**
 * The estimates in which a typed rating counts: it gives the time, it is passed (which warns), or it will count once there is
 * enough to work from. In all of them a typo must be correctable.
 */
const RATING_HELD: readonly LifeEstimateKind[] = [
	"rating",
	"past",
	"not-yet",
	"idle",
];

/** The sentence under the tiles: what "Time left" is based on, or why there is none, with the way to type in a rating. */
export function WhyLine({
	view,
	box,
	onRating,
	change,
}: {
	view: DriveHealthView;
	box: HealthBox;
	onRating: () => void;
	/** A rating that neod holds on to gets a "Change" (the sheet). */
	change?: boolean;
}) {
	return (
		<p className="drv-why">
			{view.estimate.basis}
			{view.estimate.ask && box.away === null ? (
				<>
					{" "}
					<button type="button" className="btn-link" onClick={onRating}>
						Type in the maker's rating…
					</button>
				</>
			) : null}
			{change &&
			view.ratingTb !== null &&
			RATING_HELD.includes(view.estimate.kind) &&
			box.away === null ? (
				<>
					{" "}
					<button
						type="button"
						className="btn-link"
						aria-label="Change the maker's rating"
						onClick={onRating}
					>
						Change
					</button>
				</>
			) : null}
		</p>
	);
}
