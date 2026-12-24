import {
	DISK_USE_SMALL_BYTES,
	DiskUseRange,
	type DiskUseView,
	diskUseHref,
	driveHref,
	LIFE_SHORT_DAYS,
	lifeText,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import clsx from "clsx";
import { useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Chip } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Segmented } from "@/components/ui/segmented";
import { useWideLayout } from "@/features/native/app-host";
import { errorText, neoCode } from "@/lib/errors";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";
import {
	durationText,
	momentText,
	rangeWords,
	roundSize,
	sinceWords,
} from "./format";
import {
	FIRST_ORDER,
	listedRows,
	nextOrder,
	type Order,
	type OrderKey,
} from "./listed";
import { UseList, UseTable } from "./UseRows";
import "./disk-use.css";

/** The server counts once a minute. */
const EVERY_MS = 60_000;
const DAY_MS = 86_400_000;

const RANGES = [
	{ value: "today", label: "Today" },
	{ value: "7", label: "7 days" },
	{ value: "30", label: "30 days" },
];

function useDiskUse(box: string, range: DiskUseRange) {
	const key = ["activity", "disk-use", box, range] as const;
	return useQuery({
		queryKey: key,
		queryFn: (): Promise<DiskUseView> =>
			trpcClient.activity.diskUse.query({
				box: box as DiskUseView["box"],
				range,
			}),
		// the numbers of the range before stay while the next are asked for; another box's never do
		placeholderData: (before) => (before?.box === box ? before : undefined),
		refetchInterval: useInFrontInterval(EVERY_MS, key),
	});
}

/** The rows that are not one app. */
const isRest = (row: DiskUseView["rows"][number]) =>
	row.kind === "ended" || row.kind === "host" || row.kind === "system";

/** Who wrote the most, in a sentence, then every app. Keyed by box: opened rows are of one box. */
function Numbers({
	view,
	name,
	order,
	onOrder,
}: {
	view: DiskUseView;
	name: string;
	order: Order;
	onOrder(key: OrderKey): void;
}) {
	const wide = useWideLayout();
	const timeZone = useHostInfo().data?.timeZone;
	const root = useRef<HTMLDivElement>(null);
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
	const toggle = (id: string) =>
		setOpen((before) => {
			const next = new Set(before);
			if (!next.delete(id)) next.add(id);
			return next;
		});

	const top = view.rows
		.filter((r) => !isRest(r))
		.sort((a, b) => b.writtenBytes - a.writtenBytes)[0];
	// a row that is not one app may have written more: then "the most" is only true of the apps
	const ofApps =
		top !== undefined &&
		view.rows.some((r) => isRest(r) && r.writtenBytes > top.writtenBytes);
	const show = (id: string) => {
		setOpen((before) => new Set(before).add(id));
		const row = [
			...(root.current?.querySelectorAll<HTMLElement>("[data-row]") ?? []),
		].find((el) => el.dataset.row === id);
		const button = row?.querySelector("button");
		button?.focus();
		button?.scrollIntoView?.({ block: "nearest" });
	};

	if (view.rows.length === 0 && view.small === null)
		return view.since === null ? (
			<Empty
				icon="hard-drive"
				title="Nothing is counted yet"
				text={`neod counts what the apps of ${name} read and write from the day it is installed. The first numbers take a few minutes.`}
			/>
		) : (
			<Empty
				icon="hard-drive"
				title={`No numbers ${rangeWords(view, timeZone)}`}
				text={
					view.away
						? `They are added when ${name} answers again.`
						: "neod adds to them about once a minute."
				}
			/>
		);

	const words = rangeWords(view, timeZone);
	const Rows = wide ? UseTable : UseList;
	return (
		<div className="use-numbers" ref={root}>
			{top && top.writtenBytes >= DISK_USE_SMALL_BYTES ? (
				<div className="use-say">
					<p>
						<b>{top.name}</b>
						{top.writtenBytes > view.writtenBytes / 2
							? ` wrote about ${roundSize(top.writtenBytes)} of the ${roundSize(view.writtenBytes)} written ${words}.`
							: ` wrote the most ${ofApps ? "of any app " : ""}${words}: about ${roundSize(top.writtenBytes)} of ${roundSize(view.writtenBytes)}.`}
					</p>
					<button
						type="button"
						className="btn-link"
						onClick={() => show(top.id)}
					>
						<span className="use-cut">{`Show ${top.name}`}</span>
					</button>
				</div>
			) : null}
			<Rows
				rows={listedRows(view, order)}
				box={view.box}
				readBytes={view.readBytes}
				writtenBytes={view.writtenBytes}
				order={order}
				onOrder={onOrder}
				open={open}
				onToggle={toggle}
			/>
		</div>
	);
}

/** What the numbers are of, what is missing from them, and the way to the drives. */
function Page({
	view,
	order,
	onOrder,
}: {
	view: DiskUseView;
	order: Order;
	onOrder(key: OrderKey): void;
}) {
	const timeZone = useHostInfo().data?.timeZone;
	const name = view.boxes.find((b) => b.box === view.box)?.name ?? view.box;
	const { away, since } = view;
	// how long there are numbers for: of a box that is away, up to when it was last counted
	const counted =
		since === null ? null : (away ? (away.lastAt ?? since) : view.at) - since;
	return (
		<>
			{away ? (
				<Banner
					kind="warn"
					title={`${name} is ${away.why === "updating" ? "being updated" : "offline"}`}
				>
					{away.lastAt === null
						? "neod has not heard from it yet."
						: `These are the numbers up to ${momentText(away.lastAt, timeZone)}. They go on when it answers again.`}
				</Banner>
			) : null}
			{since !== null && counted !== null && counted < DAY_MS ? (
				<Banner
					kind="info"
					title={`neod has counted for ${durationText(counted)}`}
				>
					{`It started ${momentText(since, timeZone)}.`}
					{view.firstDayOnly
						? " There is nothing older yet, so all three ranges show the same."
						: ""}
				</Banner>
			) : null}
			<Numbers
				key={view.box}
				view={view}
				name={name}
				order={order}
				onOrder={onOrder}
			/>
			<p className="use-foot">
				{`Written and read on the drives of ${name}, added together. NAS shares are not counted: they do not wear these drives.`}
				{since === null
					? ""
					: ` neod has counted ${sinceWords(view, since, timeZone)}. Nothing from before that is shown.`}
			</p>
			{view.drives.length > 0 ? (
				<div className="use-drives">
					<h2>{`Drives of ${name}`}</h2>
					<div>
						{view.drives.map((drive) => (
							<NavLink
								key={drive.key}
								className="use-drive"
								href={driveHref(view.box, drive.key)}
							>
								<Icon name="hard-drive" size="sm" />
								<span>
									<b>{drive.title}</b>
									<em
										className={clsx(
											drive.lifeDays !== null &&
												drive.lifeDays < LIFE_SHORT_DAYS &&
												"use-warn",
										)}
									>
										{drive.lifeDays === null
											? "health and wear"
											: `${lifeText(drive.lifeDays)} left`}
									</em>
								</span>
								<Icon name="chevron-right" size="sm" />
							</NavLink>
						))}
					</div>
				</div>
			) : null}
		</>
	);
}

/**
 * Activity > Disk use: which app reads and writes how much on the drives, per computer. The box and the range are in the
 * address (`/activity/use/<box>?range=30`), so a drive can link here.
 */
export function DiskUseTab({
	box = "local",
	range: asked,
}: {
	box?: string;
	range?: string;
}) {
	const range = DiskUseRange.catch("today").parse(asked);
	const router = useRouter({ warn: false });
	const wide = useWideLayout();
	const use = useDiskUse(box, range);
	const [order, setOrder] = useState(FIRST_ORDER);
	const view = use.data;
	// the computers of the last answer: a box that is asked for the first time has no data yet, and its chips stay
	const known = useRef<DiskUseView["boxes"]>([]);
	if (view) known.current = view.boxes;
	// removed while the tab was open: what is still held of it is of nothing
	const gone = use.isError && neoCode(use.error) === "NOT_FOUND";
	const boxes = gone
		? known.current.filter((b) => b.box !== box)
		: known.current;
	const to = (next: string, of: DiskUseRange) =>
		router?.history.replace(diskUseHref(next, of));
	return (
		<div className="use">
			<div className="use-bar">
				<Segmented
					label="Time"
					size="md"
					block={!wide}
					options={RANGES}
					value={range}
					onValueChange={(v) => to(box, v as DiskUseRange)}
				/>
				{boxes.length > 1 ? (
					// biome-ignore lint/a11y/useSemanticElements: a div group avoids fieldset's default styling
					<div className="chips" role="group" aria-label="Box">
						{boxes.map((b) => (
							<Chip
								key={b.box}
								pressed={b.box === box}
								color={b.color ?? undefined}
								onClick={() => to(b.box, range)}
							>
								{b.name}
							</Chip>
						))}
					</div>
				) : null}
			</div>
			{gone ? (
				<Banner
					kind="info"
					action={
						<NavLink className="btn btn-secondary btn-sm" href="/activity/use">
							This server
						</NavLink>
					}
				>
					{errorText(use.error)}
				</Banner>
			) : view ? (
				<>
					{use.isError ? (
						<Banner kind="warn" title="Could not read the disk use again">
							{`These are the numbers from before. ${errorText(use.error)}`}
						</Banner>
					) : null}
					<Page
						view={view}
						order={order}
						onOrder={(key) => setOrder((before) => nextOrder(before, key))}
					/>
				</>
			) : use.isError ? (
				<Banner kind="error" title="Could not read the disk use">
					{errorText(use.error)}
				</Banner>
			) : (
				<Skeleton kind="rows" lines={6} />
			)}
		</div>
	);
}
