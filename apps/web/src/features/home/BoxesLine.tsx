import type { ActivityGlanceView, BoxView } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { BoxChip } from "@/components/BoxChip";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { isPlainClick, useGo } from "@/components/shell/nav";
import { mayOpen } from "@/features/access/model";
import { useAccess } from "@/features/access/useAccess";
import { bytes, percent } from "@/features/activity/format";
import { momentText } from "@/features/diskuse/format";
import { addedBoxes, useBoxes } from "@/features/settings/boxes/queries";
import { neoCode } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { formatTime } from "@/lib/format";
import { useHostInfo } from "@/lib/host";
import { trpcClient } from "@/lib/trpc";
import { useRefetchOnFront } from "@/lib/visible-interval";
import "@/components/box-chip.css";

/** The state of an added box in a few words, for one line. */
function stateWords(box: BoxView): string {
	switch (box.link) {
		case "online":
			return "online";
		case "connecting":
			return "connecting";
		case "offline":
			return `offline since ${formatTime(box.since)}`;
		case "mismatch":
			return "runs another version";
		case "refused":
			return "refused";
	}
}

const glanceKey = ["activity", "glance"] as const;
/** Nothing is sampled for Home: it shows the last reading there is, so there is no need to ask often. */
const GLANCE_MS = 15_000;

/**
 * What Home says of other computers. With a second box and Activity allowed there is a row per computer (`rows`), else the
 * one line about the boxes that were added. With one box nothing more is asked than before; only a network that may not
 * see Settings cannot know of a box without asking Activity.
 */
function useComputers() {
	const features = useFeatures();
	const levels = useAccess()?.levels;
	// The feature is on and this network may see Settings: a hidden app would refuse the read, and the refusal is audited.
	const settings =
		features?.includes("settings") === true && mayOpen(levels, "settings");
	const activity =
		features?.includes("activity") === true && mayOpen(levels, "activity");
	const boxes = useBoxes({ enabled: settings });
	const added = settings ? addedBoxes(boxes.data) : [];
	const wanted = activity && (settings ? added.length > 0 : true);
	const front = useRefetchOnFront(glanceKey);
	const glance = useQuery({
		queryKey: glanceKey,
		queryFn: (): Promise<ActivityGlanceView[]> =>
			trpcClient.activity.glance.query(),
		enabled: wanted,
		refetchInterval: (query) =>
			front && (query.state.data?.length ?? 0) > 1 ? GLANCE_MS : false,
		retry: (failures, error) =>
			neoCode(error) !== "UNAUTHENTICATED" &&
			neoCode(error) !== "NOT_FOUND" &&
			failures < 1,
	});
	const rows =
		wanted && (glance.data?.length ?? 0) > 1 ? (glance.data ?? null) : null;
	return {
		rows,
		/** The numbers are on their way: the line is not drawn to be taken away again. */
		waiting: wanted && glance.isPending,
		added,
		addressOf: (id: string) => boxes.data?.find((b) => b.id === id)?.address,
	};
}

/**
 * One line under the status of the host: each box that was added, with its colour and state. It shows only when a box has been
 * added and there are no rows of the computers (`Computers`); a host without one looks as it always did. It opens Settings,
 * where the boxes are managed.
 */
export function BoxesLine() {
	const go = useGo();
	const { rows, waiting, added } = useComputers();
	if (rows || waiting || added.length === 0) return null;
	return (
		<ul className="hm-boxes" aria-label="Other computers">
			{added.map((box) => (
				<li key={box.id}>
					<a
						href="/settings/boxes"
						onClick={(event) => {
							if (event.defaultPrevented || !isPlainClick(event)) return;
							event.preventDefault();
							go("/settings/boxes");
						}}
					>
						<BoxChip name={box.name} color={box.color} />
						<span className={box.link === "online" ? undefined : "is-away"}>
							{stateWords(box)}
						</span>
					</a>
				</li>
			))}
		</ul>
	);
}

function Value({
	label,
	value,
	sub,
	mark,
}: {
	label: string;
	value: string;
	sub?: string;
	/** A disk that is nearly full. */
	mark?: "warn" | "bad" | undefined;
}) {
	return (
		<span className={mark ? `hm-pc-v is-${mark}` : "hm-pc-v"}>
			<span>{label}</span>
			<b className="hm-pc-num">{value}</b>
			{sub ? <small title={sub}> {sub}</small> : null}
		</span>
	);
}

function Values({
	values,
}: {
	values: NonNullable<ActivityGlanceView["values"]>;
}) {
	const { disk, tempC } = values;
	const full = disk ? (disk.usedBytes / disk.totalBytes) * 100 : 0;
	return (
		<>
			<Value label="CPU" value={percent(values.cpuPct)} />
			<Value
				label="Memory"
				value={bytes(values.memUsedBytes)}
				sub={`of ${bytes(values.memTotalBytes)}`}
			/>
			<Value
				label="Temperature"
				value={tempC === null ? "–" : `${Math.round(tempC)} °C`}
			/>
			<Value
				label="Fullest disk"
				value={disk ? `${Math.round(full)} %` : "–"}
				{...(disk ? { sub: disk.mount } : {})}
				// the thresholds of the notice about a nearly full disk
				mark={full > 95 ? "bad" : full > 85 ? "warn" : undefined}
			/>
		</>
	);
}

/** What one row says after the name, and in place of numbers where there are none. */
function words(
	computer: ActivityGlanceView,
	address: string | undefined,
	timeZone: string | undefined,
): { state: string; none: string } {
	const { name, state, since, newer, update } = computer;
	if (state === "away")
		return {
			state:
				since === null
					? "offline"
					: `offline since ${momentText(since, timeZone)}`,
			none: "No numbers while it is away. Its history is in Activity.",
		};
	if (state === "old") {
		if (newer)
			return {
				state: "newer than this server",
				none: "Update this server first: no numbers until then. Its history is in Activity.",
			};
		if (update && update.step !== "failed" && update.step !== "current")
			return {
				state: "being updated",
				none: "No numbers while it is updated. Its history is in Activity.",
			};
		return {
			state: "needs an update",
			none: `Update ${name} first: no numbers until then. Its history is in Activity.`,
		};
	}
	return {
		state: address ? `online · ${address}` : "online",
		none: "No numbers yet.",
	};
}

/** One row per computer, this server first: the few numbers there are of each, and the way to its Activity. */
export function Computers() {
	const go = useGo();
	const timeZone = useHostInfo().data?.timeZone;
	const { rows, addressOf } = useComputers();
	if (!rows) return null;
	return (
		<ul className="hm-pcs" aria-label="Computers">
			{rows.map((computer) => {
				const href = `/activity?box=${computer.box}`;
				const said = words(computer, addressOf(computer.box), timeZone);
				return (
					<li key={computer.box}>
						<a
							className="hm-pc"
							href={href}
							onClick={(event) => {
								if (event.defaultPrevented || !isPlainClick(event)) return;
								event.preventDefault();
								go(href);
							}}
						>
							<span className="hm-pc-n">
								<b className="hm-pc-title" {...colourMark(computer.color)}>
									<span className="bx-dot" aria-hidden="true" />
									<span className="hm-pc-name" title={computer.name}>
										{computer.name}
									</span>
								</b>
								<span className="hm-pc-s">{said.state}</span>
							</span>
							{computer.values ? (
								<Values values={computer.values} />
							) : (
								<span className="hm-pc-none">{said.none}</span>
							)}
							<Icon name="chevron-right" size="sm" />
						</a>
					</li>
				);
			})}
		</ul>
	);
}
