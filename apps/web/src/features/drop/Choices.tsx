import type { DropDeviceView } from "@neo/shared";
import clsx from "clsx";
import { Icon, type IconName } from "@/components/icons";
import type { Choice, Who } from "./draft";
import { useDevices, useMyDevice } from "./queries";

// "Who is it for?": the three answers and, for one of the owner's devices, which. Buttons, not radios: a press acts.

const CHOICES: { id: Who; icon: IconName; title: string; note: string }[] = [
	{
		id: "device",
		icon: "smartphone",
		title: "One of my devices",
		note: "Appears there at once if neod is open there. Else it waits.",
	},
	{
		id: "link",
		icon: "link",
		title: "Someone else",
		note: "Anyone with the link can download it",
	},
	{
		id: "room",
		icon: "users",
		title: "Several people",
		note: "Everyone can add and take files for a while",
	},
];

/** Why a choice cannot be taken, for the ones that cannot. */
export type Off = Partial<Record<Who, string>>;

export function offReasons({
	publicAddress,
	text,
	fromGuest,
	inRoom,
}: {
	/** False only when it is known that there is none. */
	publicAddress: boolean;
	/** A text is among it. */
	text: boolean;
	/** A file a guest sent is among it. */
	fromGuest: boolean;
	/** It is in an open room already: an item is in one room only. */
	inRoom?: boolean;
}): Off {
	const off: Off = {};
	if (text) off.link = "A text cannot go by link";
	if (inRoom) off.room = "It is in a room already";
	if (fromGuest) off.room = "A guest's file cannot go into a room";
	if (!publicAddress) {
		off.link = "Needs a public address";
		off.room = "Needs a public address";
	}
	return off;
}

export function Choices({
	picked,
	off,
	stacked,
	labelledBy,
	onPick,
}: {
	picked?: Who;
	off: Off;
	/** One below the other (in a dialog). */
	stacked?: boolean;
	labelledBy: string;
	onPick: (who: Who) => void;
}) {
	return (
		<fieldset
			className={clsx("dr-choices", stacked && "is-stacked")}
			aria-labelledby={labelledBy}
		>
			{CHOICES.map((choice) => (
				<button
					key={choice.id}
					type="button"
					className="dr-choice"
					aria-pressed={picked === choice.id}
					aria-disabled={off[choice.id] ? true : undefined}
					onClick={() => {
						if (!off[choice.id]) onPick(choice.id);
					}}
				>
					<span className="dr-choice-ic">
						<Icon name={choice.icon} size="lg" />
					</span>
					<span className="dr-choice-t">{choice.title}</span>
					<span className="dr-choice-n">{off[choice.id] ?? choice.note}</span>
				</button>
			))}
		</fieldset>
	);
}

const deviceIcon = (device: DropDeviceView): IconName =>
	/phone|android|ipad|tablet|pixel|galaxy/i.test(device.name)
		? "smartphone"
		: "laptop";

/** "All my devices" first, then every other one with what happens when it is chosen. */
export function DeviceList({ onChoose }: { onChoose: (to: Choice) => void }) {
	const me = useMyDevice();
	const devices = useDevices();
	const others = (devices.data ?? []).filter(
		(device) => device.id !== me.data?.id,
	);
	const row = (
		key: string,
		icon: IconName,
		name: string,
		note: string,
		to: Choice,
	) => (
		<button
			key={key}
			type="button"
			className="dr-device"
			onClick={() => onChoose(to)}
		>
			<Icon name={icon} />
			<span className="dr-device-t">
				<b>{name}</b>
				<span>{note}</span>
			</span>
			<Icon name="chevron-right" size="sm" />
		</button>
	);
	return (
		<>
			<fieldset className="dr-devices" aria-label="Which device?">
				{row(
					"all",
					"monitor-smartphone",
					"All my devices",
					"Stays in your list on every device you sign in on",
					{ who: "all" },
				)}
				{others.map((device) =>
					row(
						device.id,
						deviceIcon(device),
						device.name,
						device.open
							? "neod is open there. Appears at once."
							: "neod is not open there. It waits.",
						{ who: "device", id: device.id, name: device.name },
					),
				)}
			</fieldset>
			{devices.data && others.length === 0 ? (
				<p className="dr-help">
					Sign in to neod on your other device to send to it. Open{" "}
					<b>{window.location.host}</b> there.
				</p>
			) : null}
		</>
	);
}
