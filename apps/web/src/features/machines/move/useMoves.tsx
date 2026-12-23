import type { JobView, Machine, OriginalView } from "@neo/shared";
import { type ReactNode, useState } from "react";
import type { MenuItem } from "@/components/ui/menu";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { useMachines } from "@/features/machines/useMachines";
import { whyNot } from "@/features/settings/boxes/labels";
import "@/components/box-chip.css";
import "./move.css";
import { DeleteOriginalDialog } from "./DeleteOriginalDialog";
import { GoBackDialog } from "./GoBackDialog";
import { MoveDialog, type MoveSubject } from "./MoveDialog";
import { useOriginals } from "./queries";

type Open =
	| { kind: "move"; subject: MoveSubject; jobId?: string }
	| { kind: "back"; name: string; from: string; to: string; jobId?: string }
	| { kind: "delete"; original: OriginalView };

/**
 * What a page offers around moving a machine: the menu entries of a machine and of a kept original, and the dialogs. The dialogs are
 * the page's, not a row's: the machine leaves the list and comes back while it moves. `dialog` is rendered once.
 */
export function useMoves() {
	const boxes = useMachineBoxes();
	const { machines } = useMachines();
	const originals = useOriginals(boxes.multi);
	const [open, setOpen] = useState<Open | null>(null);
	const close = () => setOpen(null);
	const boxName = (id: string) => boxes.byId.get(id)?.name ?? "the other box";

	const goBack = (move: {
		name: string;
		from: string;
		to: string;
		jobId?: string;
	}) => setOpen({ kind: "back", ...move });
	const remove = (original: OriginalView) =>
		setOpen({ kind: "delete", original });

	/** Moving a machine to the other box, or going back where it was moved here. */
	function menuFor(m: Machine): MenuItem[] {
		// nothing is offered before it is known whether this machine has an original
		if (!boxes.multi || m.offline || m.busy || !originals.data) return [];
		const original = originals.data.find((o) => o.uuid === m.id);
		if (original)
			return original.state === "kept" && m.box === original.toBox
				? [
						{
							label: `Go back to ${boxName(original.fromBox)}…`,
							icon: "undo",
							onSelect: () =>
								goBack({
									name: m.name,
									from: original.fromBox,
									to: original.toBox,
								}),
						},
					]
				: [];
		return boxes.boxes
			.filter((box) => box.id !== m.box)
			.map((box) => ({
				label: `Move to ${box.name}…`,
				icon: "arrow-right",
				onSelect: () =>
					setOpen({
						kind: "move",
						subject: {
							name: m.name,
							from: m.box,
							to: box.id,
							vcpus: m.vcpus,
							memoryMiB: m.memoryMiB,
							diskBytes: m.diskCapacityBytes,
							running: m.state === "running",
							ip: m.ip,
						},
					}),
			}));
	}

	/** The entries of a kept original, or the reason why it has none that can be used now. */
	function originalMenu(o: OriginalView): {
		items: MenuItem[];
		reason?: string;
	} {
		if (o.state !== "kept")
			return { items: [], reason: "The move is not finished yet." };
		// going back and deleting look at both boxes
		const local = boxName("local");
		for (const id of [o.fromBox, o.toBox]) {
			const box = boxes.byId.get(id);
			const reason = box ? whyNot(box, local) : undefined;
			if (reason) return { items: [], reason };
		}
		// the moved machine was deleted: the original is all there is, and the server keeps it
		const gone =
			machines.length > 0 &&
			!machines.some((m) => m.id === o.uuid && m.box === o.toBox);
		return {
			items: [
				{
					label: `Go back to ${boxName(o.fromBox)}…`,
					icon: "undo",
					onSelect: () =>
						goBack({ name: o.name, from: o.fromBox, to: o.toBox }),
				},
				{
					label: "Delete the original…",
					icon: "trash",
					danger: true,
					disabled: gone,
					onSelect: () => remove(o),
				},
				...(gone
					? [
							{
								heading: `Not on ${boxName(o.toBox)} any more: this is the only copy`,
							},
						]
					: []),
			],
		};
	}

	/** Opens the dialog of a move (or a way back) that runs. */
	function follow(job: JobView) {
		const name = job.target ?? "";
		const original = originals.data?.find((o) => o.name === name);
		if (job.kind === "machine.moveback") {
			if (original)
				goBack({
					name,
					from: original.fromBox,
					to: original.toBox,
					jobId: job.id,
				});
			return;
		}
		setOpen({
			kind: "move",
			jobId: job.id,
			subject: {
				name,
				from: original?.fromBox ?? "local",
				to: original?.toBox ?? null,
				vcpus: 0,
				memoryMiB: 0,
				diskBytes: 0,
				running: null,
				ip: null,
			},
		});
	}

	let dialog: ReactNode = null;
	if (open?.kind === "move")
		dialog = (
			<MoveDialog
				subject={open.subject}
				jobId={open.jobId}
				boxes={boxes.byId}
				onClose={close}
				onGoBack={goBack}
			/>
		);
	else if (open?.kind === "back")
		dialog = (
			<GoBackDialog
				name={open.name}
				from={open.from}
				to={open.to}
				jobId={open.jobId}
				boxes={boxes.byId}
				onClose={close}
			/>
		);
	else if (open?.kind === "delete")
		dialog = (
			<DeleteOriginalDialog
				original={open.original}
				boxes={boxes.byId}
				onClose={close}
			/>
		);

	return {
		boxes,
		originals: originals.data,
		menuFor,
		originalMenu,
		goBack,
		remove,
		follow,
		dialog,
	};
}

export type Moves = ReturnType<typeof useMoves>;
