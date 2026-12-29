import type { DropItemView } from "@neo/shared";
import { useEffect, useId, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Choices, DeviceList, offReasons } from "./Choices";
import {
	type Choice,
	choose,
	closedShare,
	share,
	useDraft,
	useDraftContext,
	type Who,
} from "./draft";
import { useDropSettings, useRooms } from "./queries";
import { working } from "./summary";

/**
 * "Share" on a row: the same question as after putting something in. It stays until what was chosen is done, so that a
 * choice that did not work is said where it was made.
 */
export function ShareDialog({
	item,
	onClose,
}: {
	item: DropItemView;
	onClose: () => void;
}) {
	const ctx = useDraftContext();
	const settings = useDropSettings();
	const rooms = useRooms();
	const draft = useDraft();
	const [picked, setPicked] = useState<Who>();
	const [serial, setSerial] = useState<number>();
	const [last, setLast] = useState<Choice>();
	const askId = useId();
	const mine = serial !== undefined && draft?.serial === serial;
	const made = mine && draft.result !== undefined;
	const error = mine ? draft.error : undefined;
	const busy = mine && draft.busy;

	// the card on the page shows the result, or something else was put in meanwhile
	useEffect(() => {
		if (serial !== undefined && (made || !mine)) onClose();
	}, [serial, made, mine, onClose]);

	const take = (to: Choice) => {
		setLast(to);
		if (!mine) setSerial(share(item));
		choose(to, ctx);
	};
	const close = () => {
		if (serial !== undefined) closedShare(serial);
		onClose();
	};

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && close()}
			title="Who is it for?"
			subtitle={item.name}
			icon="share-2"
			size="sm"
			phone="sheet"
		>
			<span id={askId} className="sr-only">
				Who is it for?
			</span>
			{busy ? (
				<p className="dr-help" role="status">
					{working(draft as NonNullable<typeof draft>)}
				</p>
			) : picked === "device" ? (
				<DeviceList onChoose={take} />
			) : (
				<Choices
					stacked
					labelledBy={askId}
					off={offReasons({
						publicAddress: !(
							settings.data !== undefined && !settings.data.publicHostname
						),
						text: item.kind === "text",
						fromGuest: item.origin.by === "guest",
						inRoom: (rooms.data ?? []).some(
							(room) => room.id === item.origin.roomId && room.state === "open",
						),
					})}
					onPick={(who) => {
						if (who === "device") setPicked("device");
						else take({ who });
					}}
				/>
			)}
			{error && last ? (
				<Banner
					kind="error"
					title="That did not work"
					action={
						<Button size="sm" icon="refresh" onClick={() => take(last)}>
							Try again
						</Button>
					}
				>
					{error}
				</Banner>
			) : null}
		</Dialog>
	);
}
