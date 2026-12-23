import type { BoxView, Machine } from "@neo/shared";
import { useMutation } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { BoxChip } from "@/components/BoxChip";
import { Chip } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { whyNot } from "@/features/settings/boxes/labels";
import { errorText } from "@/lib/errors";
import { formatTime } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import type { MachineBoxes } from "./useMachineBoxes";

/** The box of a machine as its chip: the box's name and colour. Nothing while only one box exists. */
export function MachineBoxChip({
	machine,
	boxes,
}: {
	machine: Pick<Machine, "box">;
	boxes: MachineBoxes;
}) {
	if (!boxes.multi) return null;
	const box = boxes.byId.get(machine.box);
	return box ? (
		<BoxChip name={box.name} color={box.color} />
	) : (
		<BoxChip name={machine.box} color="gray" />
	);
}

/** Why a machine of an away box cannot be used: the sentence the disabled buttons carry. */
export function offlineReason(
	machine: Pick<Machine, "box" | "offline">,
	boxes: MachineBoxes,
): string | undefined {
	if (!machine.offline) return undefined;
	const box = boxes.byId.get(machine.box);
	const local = boxes.byId.get("local")?.name ?? "this box";
	// the sentence of the box's own state: offline, connecting, another version, refused
	return box
		? (whyNot(box, local) ?? `${box.name} is away.`)
		: "The box is away.";
}

/** The filter by box above a list: "All boxes" and one chip per box, each with its count. For a list with a second box. */
export function BoxFilter({
	boxes,
	value,
	total,
	count,
	onChange,
}: {
	boxes: MachineBoxes;
	/** A box id, or "all". */
	value: string;
	total: number;
	count: (box: string) => number;
	onChange: (value: string) => void;
}) {
	return (
		<fieldset className="chips mch-boxes">
			<legend className="sr-only">Filter by box</legend>
			<Chip
				pressed={value === "all"}
				count={total}
				onClick={() => onChange("all")}
			>
				All boxes
			</Chip>
			{boxes.boxes.map((box) => (
				<Chip
					key={box.id}
					color={box.color}
					pressed={value === box.id}
					count={count(box.id)}
					onClick={() => onChange(box.id)}
				>
					{box.name}
				</Chip>
			))}
		</fieldset>
	);
}

/**
 * The note above a list while a box is away that has entries in it: since when, what `children` says of its entries, and a
 * way to wake it.
 */
export function AwayBoxes({
	entries,
	boxes,
	children,
}: {
	entries: readonly { box?: string }[];
	boxes: MachineBoxes;
	children: (box: BoxView, count: number) => ReactNode;
}) {
	const toast = useToast();
	const wake = useMutation({
		mutationFn: (box: BoxView) => trpcClient.boxes.wake.mutate({ id: box.id }),
		onSuccess: (_data, box) =>
			toast(`Sent a wake signal to ${box.name}. It can take a minute.`, {
				kind: "info",
			}),
		onError: (error, box) =>
			toast(`Could not wake ${box.name}`, {
				kind: "error",
				sub: errorText(error),
			}),
	});
	// every box that is not online and holds entries, not only the one that is offline: its entries are greyed too
	const away = boxes.boxes.filter(
		(box) =>
			box.id !== "local" &&
			box.link !== "online" &&
			entries.some((e) => e.box === box.id),
	);
	if (away.length === 0) return null;
	const localName = boxes.byId.get("local")?.name ?? "this box";
	return (
		<div className="bx-away">
			{away.map((box) => (
				<Banner
					key={box.id}
					kind="warn"
					title={
						box.link === "offline"
							? `${box.name} has been offline since ${formatTime(box.since)}`
							: (whyNot(box, localName) ?? `${box.name} is away.`)
					}
					action={
						box.link === "offline" && box.canWake ? (
							<Button
								variant="primary"
								size="sm"
								icon="zap"
								loading={wake.isPending && wake.variables?.id === box.id}
								onClick={() => wake.mutate(box)}
							>
								Wake {box.name}
							</Button>
						) : undefined
					}
				>
					{children(box, entries.filter((e) => e.box === box.id).length)}
				</Banner>
			))}
		</div>
	);
}

/** `AwayBoxes` over the machines list: its machines are shown the way they were. */
export function OfflineBoxesBanner({
	machines,
	boxes,
}: {
	machines: readonly Machine[];
	boxes: MachineBoxes;
}) {
	return (
		<AwayBoxes entries={machines} boxes={boxes}>
			{(_box, count) => (
				<>
					Its {count === 1 ? "machine is" : `${count} machines are`} shown the
					way {count === 1 ? "it was" : "they were"}. You cannot start, stop or
					open {count === 1 ? "it" : "them"} until the box is back.
				</>
			)}
		</AwayBoxes>
	);
}
