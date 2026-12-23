import type { BoxView, DockerLeftOut } from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { type ComponentProps, useState } from "react";
import "@/components/box-chip.css";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { ConfirmDialog } from "@/components/ui/dialog";
import { AwayBoxes, BoxFilter } from "@/features/machines/MachineBox";
import type { MachineBoxes } from "@/features/machines/useMachineBoxes";
import { whyNot } from "@/features/settings/boxes/labels";
import { formatDateTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { useInFrontInterval } from "@/lib/visible-interval";

// What the Docker lists show of a second box. With one box nothing of this is drawn and no call names a box.

/** An entry of a Docker list: `box` is absent for this server. */
type OnBox = { box?: string; offline?: boolean; seenAt?: number | null };

export const boxOf = (entry: { box?: string }): string => entry.box ?? "local";

const elsewhere = (entry: { box?: string }): string | undefined =>
	entry.box === "local" ? undefined : entry.box;

/** What tells an entry from the same one on another box; the id alone for this server. */
export function keyOf(entry: { id: string; box?: string }): string {
	const box = elsewhere(entry);
	return box ? `${box}:${entry.id}` : entry.id;
}

/** What a call about an entry adds so that it reaches the entry's box (nothing for this server). */
export function onItsBox(entry: { box?: string }): { box?: string } {
	const box = elsewhere(entry);
	return box ? { box } : {};
}

/** The name of the box an entry is on. */
export const boxName = (entry: { box?: string }, boxes: MachineBoxes): string =>
	boxes.byId.get(boxOf(entry))?.name ?? "another computer";

/** A name as a message says it: with its box for an entry that is not on this server. */
export const onBox = (
	name: string,
	entry: { box?: string },
	boxes: MachineBoxes,
): string => (elsewhere(entry) ? `${name} on ${boxName(entry, boxes)}` : name);

/** Why an entry cannot be used now: its box is away, or did not give this list. Undefined while it can. */
export function awayReason(
	entry: OnBox,
	boxes: MachineBoxes,
): string | undefined {
	if (!elsewhere(entry)) return undefined;
	const box = boxes.byId.get(boxOf(entry));
	if (box && box.link !== "online")
		return whyNot(box, boxes.byId.get("local")?.name ?? "this server");
	return entry.offline
		? `${boxName(entry, boxes)} did not answer. This is what it said last.`
		: undefined;
}

/**
 * What a confirmation is about: what it showed when it was opened. An entry of another box stays in it whatever becomes of
 * it; one of this server that is gone drops out, and the server refuses what it will not do. `why` says that nothing can
 * be done now: the box of one of them is away, or an entry of another box is not there as it was.
 */
export function held<T extends OnBox>(
	opened: readonly T[],
	now: (entry: T) => T | undefined,
	boxes: MachineBoxes,
	name: (entry: T) => string,
): { list: T[]; why?: string } {
	const list = opened.filter((entry) => elsewhere(entry) || now(entry));
	for (const entry of list) {
		if (!elsewhere(entry)) continue;
		const current = now(entry);
		const why =
			awayReason(current ?? entry, boxes) ??
			(current ? undefined : `${name(entry)} changed since this was opened.`);
		if (why) return { list, why };
	}
	return { list };
}

/** A confirmation about entries a box may take away: with `why` it says so and does nothing. */
export function BoxConfirmDialog({
	why,
	message,
	onConfirm,
	...props
}: ComponentProps<typeof ConfirmDialog> & { why?: string | undefined }) {
	// the call itself changes the lists under the dialog: that is no reason to show
	const [running, setRunning] = useState(false);
	const reason = running ? undefined : why;
	return (
		<ConfirmDialog
			{...props}
			confirmDisabled={Boolean(reason)}
			message={
				reason ? (
					<>
						{message}
						<strong role="alert" style={{ display: "block", marginTop: 8 }}>
							{reason} Nothing is done.
						</strong>
					</>
				) : (
					message
				)
			}
			onConfirm={async () => {
				setRunning(true);
				try {
					await onConfirm();
				} catch (error) {
					setRunning(false);
					throw error;
				}
			}}
		/>
	);
}

/** The filter by box of a list page: the chosen box while it exists, else "all". */
export function useBoxFilter(boxes: MachineBoxes) {
	const [chosen, setFilter] = useState("all");
	const filter = boxes.multi && boxes.byId.has(chosen) ? chosen : "all";
	return {
		filter,
		setFilter,
		inFilter: (entry: { box?: string }) =>
			filter === "all" || boxOf(entry) === filter,
	};
}

export function DockerBoxFilter({
	boxes,
	entries,
	value,
	onChange,
}: {
	boxes: MachineBoxes;
	entries: readonly { box?: string }[];
	value: string;
	onChange: (value: string) => void;
}) {
	if (!boxes.multi) return null;
	return (
		<div className="dkr-tagrow">
			<Icon name="server" size="sm" />
			<BoxFilter
				boxes={boxes}
				value={value}
				total={entries.length}
				count={(box) => entries.filter((e) => boxOf(e) === box).length}
				onChange={onChange}
			/>
		</div>
	);
}

type List = DockerLeftOut["list"];
const LIST_REFRESH_MS = 15_000;
const leftOutKey = ["docker", "left-out"] as const;

const counted = (list: List, count: number) =>
	count === 1 ? `1 ${list.slice(0, -1)}` : `${count} ${list}`;

/** What a list has to say about the other boxes: one that is away, and rows it could not show. */
export function DockerBoxNotes({
	boxes,
	entries,
	list,
	filter,
}: {
	boxes: MachineBoxes;
	entries: readonly OnBox[];
	list: List;
	filter: string;
}) {
	const leftOut = useQuery({
		queryKey: leftOutKey,
		queryFn: () => trpcClient.docker.leftOut.query(),
		enabled: boxes.multi,
		refetchInterval: useInFrontInterval(LIST_REFRESH_MS, leftOutKey),
	});
	if (!boxes.multi) return null;
	const shown = (leftOut.data ?? []).filter(
		(l) => l.list === list && (filter === "all" || l.box === filter),
	);
	const inView = entries.filter((e) => filter === "all" || boxOf(e) === filter);
	if (shown.length === 0 && inView.length === 0) return null;
	return (
		<div className="mt12">
			<AwayBoxes entries={inView} boxes={boxes}>
				{(box: BoxView, count: number) => {
					const times = inView.flatMap((e) =>
						e.box === box.id && e.seenAt ? [e.seenAt] : [],
					);
					return (
						<>
							Its{" "}
							{count === 1 ? `${list.slice(0, -1)} is` : `${count} ${list} are`}{" "}
							shown the way {count === 1 ? "it was" : "they were"}
							{times.length > 0
								? ` at ${formatDateTime(Math.min(...times))}`
								: ""}
							. You cannot start, stop or open {count === 1 ? "it" : "them"}{" "}
							until {box.name} is back.
						</>
					);
				}}
			</AwayBoxes>
			{shown.map((l) => (
				<Banner key={l.box} kind="warn">
					{counted(list, l.count)} of {l.name} could not be read and{" "}
					{l.count === 1 ? "is" : "are"} not shown.
				</Banner>
			))}
		</div>
	);
}

/** Whether the compose project an entry names can be linked as an app: on another box only a container there tells. */
export const isApp = (
	entry: { box?: string; stack: string | null },
	containers: readonly { box?: string; stack: string | null }[],
): boolean =>
	!elsewhere(entry) ||
	containers.some((c) => c.box === entry.box && c.stack === entry.stack);
