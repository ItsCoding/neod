import type { Machine, PowerAction } from "@neo/shared";
import { type ReactNode, useCallback, useState } from "react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import type { MenuAction, MenuItem } from "@/components/ui/menu";
import { usePower } from "@/features/machines/useMachines";
import { TOUCH_QUERY, useMediaQuery } from "@/lib/hooks";

type Confirming = {
	machine: Machine;
	action: "forceOff" | "reboot" | "shutdown";
};

const CONFIRM: Record<
	Confirming["action"],
	{
		title: (name: string) => string;
		message: string;
		confirm: string;
		danger: boolean;
	}
> = {
	forceOff: {
		title: (name) => `Force off ${name}?`,
		message:
			"This cuts the virtual power like pulling the plug. Unsaved work in the guest may be lost, and the filesystem may need a check on the next boot.",
		confirm: "Force off machine",
		danger: true,
	},
	shutdown: {
		title: (name) => `Shut down ${name}?`,
		message:
			"Sends an ACPI shutdown request. The guest closes programs and powers off, which takes a moment.",
		confirm: "Shut down machine",
		danger: false,
	},
	reboot: {
		title: (name) => `Restart ${name}?`,
		message:
			"Sends an ACPI reboot request. The guest closes programs and restarts, which takes about a minute.",
		confirm: "Restart machine",
		danger: false,
	},
};

/**
 * Power actions for a machine. Force off and a restart of a running machine ask first; the rest run at once.
 * `dialog` must be rendered once by the page that uses `request`.
 */
export function usePowerControl(): {
	request: (machine: Machine, action: PowerAction) => void;
	dialog: ReactNode;
} {
	const power = usePower();
	const [confirming, setConfirming] = useState<Confirming | null>(null);
	// The icon-only Shut down of a card sits next to Console, one tap from a finger: it asks first on a touch screen (N1).
	const touch = useMediaQuery(TOUCH_QUERY, false);

	const request = useCallback(
		(machine: Machine, action: PowerAction) => {
			if (action === "forceOff") {
				setConfirming({ machine, action });
			} else if (action === "reboot" && machine.state === "running") {
				setConfirming({ machine, action });
			} else if (action === "shutdown" && touch) {
				setConfirming({ machine, action });
			} else {
				void power(machine.name, action);
			}
		},
		[power, touch],
	);

	const dialog = confirming ? (
		<ConfirmDialog
			open
			onOpenChange={(open) => {
				if (!open) setConfirming(null);
			}}
			title={CONFIRM[confirming.action].title(confirming.machine.name)}
			message={CONFIRM[confirming.action].message}
			confirmLabel={CONFIRM[confirming.action].confirm}
			danger={CONFIRM[confirming.action].danger}
			// the dialog waits for the call and shows a failure in itself
			onConfirm={() =>
				power(confirming.machine.name, confirming.action, { inline: true })
			}
		/>
	) : null;

	return { request, dialog };
}

/** The one quick action of a row: Shut down (running), Resume (paused), Start (stopped). Nothing while busy. */
export function QuickPower({
	machine,
	request,
}: {
	machine: Machine;
	request: (machine: Machine, action: PowerAction) => void;
}) {
	if (machine.busy) return null;
	if (machine.state === "running") {
		return (
			<Button
				variant="ghost"
				size="sm"
				iconOnly
				icon="power"
				aria-label={`Shut down ${machine.name}`}
				title="Shut down"
				onClick={() => request(machine, "shutdown")}
			/>
		);
	}
	if (machine.state === "paused") {
		return (
			<Button size="sm" icon="play" onClick={() => request(machine, "resume")}>
				Resume
			</Button>
		);
	}
	if (machine.state === "stopped") {
		return (
			<Button size="sm" icon="play" onClick={() => request(machine, "start")}>
				Start
			</Button>
		);
	}
	return null;
}

/** Power items of the row menu, by state. Empty while busy (the page shows the operation instead). */
export function powerMenuItems(
	machine: Machine,
	request: (machine: Machine, action: PowerAction) => void,
): MenuItem[] {
	if (machine.busy) return [];
	const item = (
		label: string,
		action: PowerAction,
		extra: Partial<MenuAction> = {},
	): MenuAction => ({
		label,
		...extra,
		onSelect: () => request(machine, action),
	});
	const forceOff = item("Force off…", "forceOff", {
		icon: "zap",
		danger: true,
	});
	switch (machine.state) {
		case "running":
			return [
				item("Shut down (ACPI)", "shutdown", { icon: "power" }),
				item("Restart", "reboot", { icon: "restart" }),
				item("Pause", "pause", { icon: "pause" }),
				{ divider: true },
				forceOff,
			];
		case "paused":
			return [
				item("Resume", "resume", { icon: "play" }),
				item("Shut down (ACPI)", "shutdown", { icon: "power" }),
				{ divider: true },
				forceOff,
			];
		case "stopped":
			return [item("Start", "start", { icon: "play" })];
		default:
			return [forceOff];
	}
}
