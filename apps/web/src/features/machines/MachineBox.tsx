import type { BoxView, Machine } from "@neo/shared";
import { useMutation } from "@tanstack/react-query";
import { BoxChip } from "@/components/BoxChip";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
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
	const name = boxes.byId.get(machine.box)?.name ?? "The box";
	return `${name} is offline.`;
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
	const away = boxes.boxes.filter(
		(box) =>
			box.id !== "local" &&
			box.link === "offline" &&
			machines.some((m) => m.box === box.id),
	);
	if (away.length === 0) return null;
	return (
		<div className="mch-offline">
			{away.map((box) => {
				const count = machines.filter((m) => m.box === box.id).length;
				return (
					<Banner
						key={box.id}
						kind="warn"
						title={`${box.name} has been offline since ${formatTime(box.since)}`}
						action={
							box.canWake ? (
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
