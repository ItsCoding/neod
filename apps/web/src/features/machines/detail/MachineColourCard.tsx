import type { Color, Machine, MachineDetail } from "@neo/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { ColourField, colourName } from "@/components/ColourField";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { TabPreview } from "@/components/TabPreview";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { mergeIntoDetails } from "@/features/machines/detail/queries";
import { applyMachinesEvent, machinesKey } from "@/features/machines/queries";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { useMachineColourByName } from "@/features/machines/useMachineColours";
import { SidebarHeading } from "@/features/native/AppSidebar";
import { targetsKey } from "@/features/terminal/queries";
import { usePhoneDevice } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";

/** `machines.colour.set`: the caches take the answer at once, and the terminal's targets are read again. */
function useSetColour(m: MachineDetail) {
	const queryClient = useQueryClient();
	const toast = useToast();
	return useMutation({
		// one after the other, so that the last pick is the one that stays (the arrow keys walk through the swatches)
		scope: { id: `machine-colour-${m.id}` },
		mutationFn: (color: Color | null) =>
			trpcClient.machines.colour.set.mutate({ id: m.id, color }),
		onSuccess: (machine) => {
			const event = { kind: "upsert" as const, machine };
			queryClient.setQueryData<Machine[]>(
				machinesKey,
				(list) => list && applyMachinesEvent(list, event),
			);
			mergeIntoDetails(queryClient, event);
			void queryClient.invalidateQueries({ queryKey: targetsKey });
		},
		onError: (error) =>
			toast.error(`Could not change the colour of ${m.name}`, error),
	});
}

/** Phone: the colour in a word, and the sheet that changes it (Save or Cancel). */
function ColourSheet({
	m,
	like,
}: {
	m: MachineDetail;
	like: { color?: Color };
}) {
	const set = useSetColour(m);
	const form = useId();
	const [open, setOpen] = useState(false);
	const [picked, setPicked] = useState<Color | null>();
	const own = m.color ?? null;
	const value = picked === undefined ? own : picked;
	const shown = own ?? like.color;
	return (
		<div className="mch-colour-row">
			{shown ? <span className="bx-dot" {...colourMark(shown)} /> : null}
			<span className="grow">
				Colour: {own ? colourName(own) : "like its box"}
			</span>
			<Dialog
				open={open}
				onOpenChange={(next) => {
					if (next) setPicked(undefined);
					setOpen(next);
				}}
				trigger={
					<Button size="sm" aria-label={`Change the colour of ${m.name}`}>
						Change…
					</Button>
				}
				title={`Colour of ${m.name}`}
				size="sm"
				footer={
					<>
						<Button onClick={() => setOpen(false)}>Cancel</Button>
						<Button variant="primary" type="submit" form={form}>
							Save
						</Button>
					</>
				}
			>
				<form
					id={form}
					onSubmit={(event) => {
						event.preventDefault();
						if (value !== own) set.mutate(value);
						setOpen(false);
					}}
				>
					<ColourField
						value={value}
						onChange={setPicked}
						sample={m.name}
						like={like}
					/>
				</form>
			</Dialog>
		</div>
	);
}

/**
 * A machine's colour on its Overview: "Like its box", or an own one. With room it is picked right here and applies at once (with
 * the arrow keys: on Enter or when the swatches are left); on a phone it is changed in a sheet.
 */
export function MachineColourCard({ m }: { m: MachineDetail }) {
	const boxes = useMachineBoxes();
	const phone = usePhoneDevice();
	const set = useSetColour(m);
	/** What was just picked, until the answer is there. State of its own: a radio that waits for the request flicks back first. */
	const [picked, setPicked] = useState<Color | null>();
	const box = m.box === "local" ? boxes.local : boxes.byId.get(m.box);
	const like = { color: box?.color };
	const card = (
		<div className="card card-b">
			{phone ? (
				<ColourSheet m={m} like={like} />
			) : (
				<ColourField
					value={picked === undefined ? (m.color ?? null) : picked}
					onChange={setPicked}
					onCommit={(color) => {
						// walked back to what the machine has: nothing to save, unless a save is under way
						if (color === (m.color ?? null) && !set.isPending) {
							setPicked(undefined);
							return;
						}
						// called for the last save only, and leaves a pick that was walked to since
						set.mutate(color, {
							onSettled: () =>
								setPicked((now) => (now === color ? undefined : now)),
						});
					}}
					sample={m.name}
					like={like}
				/>
			)}
		</div>
	);
	if (phone) return card;
	return (
		<>
			{card}
			<WhereItShows name={m.title ?? m.name} machine={m.name} />
		</>
	);
}

/** The places that are drawn in the machine's colour, with a picture of two of them. */
function WhereItShows({ name, machine }: { name: string; machine: string }) {
	const colour = useMachineColourByName()(machine);
	return (
		<div className="card card-b mch-where">
			<h3>Where this colour shows</h3>
			<p>
				The list of machines, this page's header, and everything in Terminal.
			</p>
			<div aria-hidden="true">
				<TabPreview color={colour} icon="monitor" name={name} />
				<div className="mch-where-side">
					<SidebarHeading title={name} colour={colour} />
					<span className="nv-i" {...colourMark(colour)}>
						<span className="nv-l">
							<Icon name="terminal" />
						</span>
						<span className="nv-t">{name}</span>
					</span>
				</div>
			</div>
		</div>
	);
}
