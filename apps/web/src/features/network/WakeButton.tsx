import type { LanDevice, WakeState } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/toast";
import { usePower } from "@/features/machines/useMachines";
import {
	deviceKey,
	devicesKey,
	topologyKey,
	useCanChange,
	useWake,
	useWakeState,
} from "./queries";

/** `23 s`, `1 min 5 s`: how long a device took to come up. */
export function afterText(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds} s`;
	const rest = seconds % 60;
	return rest === 0
		? `${Math.floor(seconds / 60)} min`
		: `${Math.floor(seconds / 60)} min ${rest} s`;
}

/** What a wake says, or null when none was sent lately. */
export function wakeText(state: WakeState, online = false): string | null {
	switch (state.state) {
		case "waiting":
			return "Waiting for an answer…";
		case "awake":
			return state.answeredAfterMs === null
				? "Awake"
				: `Awake after ${afterText(state.answeredAfterMs)}`;
		case "noAnswer":
			return "No answer after 2 minutes";
		case "sent":
			// a device neo never saw has no address to wait on: the device list says when it came up
			return online
				? "Awake"
				: "Wake-up packet sent. neod has no address to check whether it came up.";
		default:
			return null;
	}
}

/** A neo machine is started through the Machines power call, not woken with a packet. */
function StartButton({ device }: { device: LanDevice }) {
	const power = usePower();
	const canChange = useCanChange();
	const queryClient = useQueryClient();
	const [starting, setStarting] = useState(false);
	// the second read below is dropped when the button goes away first
	const again = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(again.current), []);
	if (!device.vm || (device.online && !starting)) return null;
	const machine = device.vm.name;
	const refresh = () =>
		Promise.all(
			[topologyKey, devicesKey, deviceKey(device.mac)].map((queryKey) =>
				queryClient.invalidateQueries({ queryKey }),
			),
		);
	const start = async () => {
		setStarting(true);
		try {
			await power(machine, "start");
			await refresh();
			// the host keeps the machine states for a few seconds: ask once more when they are fresh
			again.current = setTimeout(() => void refresh(), 6_000);
		} finally {
			setStarting(false);
		}
	};
	return (
		<Button
			icon="play"
			disabled={!canChange}
			loading={starting}
			aria-label={`Start ${device.displayName}`}
			onClick={() => void start()}
		>
			{starting ? "Starting…" : "Start"}
		</Button>
	);
}

/**
 * Wake-on-LAN for a device that is off: sends the magic packet and then follows the answer ("Waiting for an answer…", "Awake after
 * 23 s", "No answer after 2 minutes"). A neo machine gets Start instead. Shown while the device is offline or a wake is running or
 * has just finished. The Overview uses it too.
 */
export function WakeButton({ device }: { device: LanDevice }) {
	if (device.vm) return <StartButton device={device} />;
	return <Wake device={device} />;
}

function Wake({ device }: { device: LanDevice }) {
	const wake = useWake();
	const state = useWakeState(device.mac);
	const toast = useToast();
	const canChange = useCanChange();
	const progress = state.data ? wakeText(state.data, device.online) : null;
	const waiting = state.data?.state === "waiting";
	if (device.online && progress === null) return null;

	const send = () =>
		wake.mutate(device.mac, {
			onSuccess: (result) => {
				if (result.status === "alreadyOnline")
					toast(`${device.displayName} is already online`, { kind: "info" });
			},
			onError: (error) =>
				toast.error(`Could not wake ${device.displayName}`, error),
		});

	return (
		<span className="net-wake">
			{device.online || waiting ? null : (
				<Button
					icon="power"
					disabled={!canChange}
					loading={wake.isPending}
					aria-label={`Wake ${device.displayName}`}
					onClick={send}
				>
					Wake
				</Button>
			)}
			{progress ? (
				<span className="net-wake-state muted t13" role="status">
					{waiting ? <Icon name="loader" size="sm" spin /> : null}
					{progress}
				</span>
			) : null}
		</span>
	);
}
