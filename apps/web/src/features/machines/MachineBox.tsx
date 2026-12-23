import type { BoxView, Machine } from "@neo/shared";
import { useMutation } from "@tanstack/react-query";
import { BoxChip } from "@/components/BoxChip";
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

/**
 * The note above the list while a box is away: since when, that its machines are shown the way they were, and a way to wake it.
 */
export function OfflineBoxesBanner({
	machines,
	boxes,
}: {
	machines: readonly Machine[];
	boxes: MachineBoxes;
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
	// every box that is not online and holds machines, not only the one that is offline: its machines are greyed too
	const away = boxes.boxes.filter(
		(box) =>
			box.id !== "local" &&
			box.link !== "online" &&
			machines.some((m) => m.box === box.id),
	);
	if (away.length === 0) return null;
	const localName = boxes.byId.get("local")?.name ?? "this box";
	return (
		<div className="mch-offline">
			{away.map((box) => {
				const count = machines.filter((m) => m.box === box.id).length;
				return (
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
						Its {count === 1 ? "machine is" : `${count} machines are`} shown the
						way {count === 1 ? "it was" : "they were"}. You cannot start, stop
						or open {count === 1 ? "it" : "them"} until the box is back.
					</Banner>
				);
			})}
		</div>
	);
}
