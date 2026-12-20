import { type Ref, useEffect, useImperativeHandle } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { type ConsoleState, useVnc, type VncControls } from "./useVnc";

export type { ConsoleState } from "./useVnc";

const COPY: Record<
	Exclude<ConsoleState, "live">,
	{ title: string; text: (machine: string, reason: string | null) => string }
> = {
	connecting: { title: "Connecting…", text: () => "Opening the console." },
	reconnecting: {
		title: "Connection lost",
		text: () => "Reconnecting. The machine itself keeps running.",
	},
	expired: {
		title: "Signed out",
		text: () => "Your sign-in has ended. Sign in again to use the console.",
	},
	forbidden: {
		title: "Console refused",
		text: (_machine, reason) => reason || "The server refused the console.",
	},
	stopped: {
		title: "Not running",
		text: (machine, reason) => reason || `${machine} is not running.`,
	},
	error: {
		title: "Console unavailable",
		text: (_machine, reason) => reason || "The console could not be reached.",
	},
	paused: {
		title: "Disconnected",
		text: (_machine, reason) => reason || "The console is not connected.",
	},
};

/**
 * The screen of a running machine: noVNC on the WebSocket of `/ws/console/<machine>`. Owns the connection; the
 * toolbar of the Console tab drives it through `controls`. `onState` reports every change of the connection state.
 */
export function ConsoleView({
	machine,
	onState,
	viewOnly = false,
	expectRunning = false,
	controls,
}: {
	machine: string;
	onState?: (state: ConsoleState) => void;
	viewOnly?: boolean;
	/** The page shows the machine as running: a "not running" answer is retried, see `useVnc`. */
	expectRunning?: boolean;
	controls?: Ref<VncControls>;
}) {
	const vnc = useVnc(machine, { viewOnly, expectRunning });
	const go = useGo();
	useImperativeHandle(controls, () => vnc, [vnc]);

	useEffect(() => {
		onState?.(vnc.state);
	}, [vnc.state, onState]);

	const { state } = vnc;

	const copy = state === "live" ? null : COPY[state];
	return (
		<section
			className="mch-stage mch-vnc"
			data-wm-raw-keys
			data-state={state}
			aria-label={`Screen of ${machine}`}
		>
			<div ref={vnc.containerRef} className="mch-vnc-canvas" />
			{vnc.frame ? (
				<img
					className="mch-vnc-frame"
					src={vnc.frame}
					alt=""
					aria-hidden="true"
				/>
			) : null}
			{copy ? (
				<div className="mch-ov is-glass" role="status">
					<div className="mch-ovc">
						<Icon
							name={
								state === "connecting" || state === "reconnecting"
									? "loader"
									: state === "stopped"
										? "power"
										: "x-circle"
							}
							size="xl"
							spin={state === "connecting" || state === "reconnecting"}
						/>
						<h3>{copy.title}</h3>
						<p>{copy.text(machine, vnc.reason)}</p>
						{state === "paused" ? (
							<div className="mch-ovb">
								<Button variant="primary" icon="play" onClick={vnc.retry}>
									Connect
								</Button>
							</div>
						) : null}
						{state === "reconnecting" || state === "error" ? (
							<div className="mch-ovb">
								<Button variant="primary" icon="restart" onClick={vnc.retry}>
									{state === "error" ? "Try again" : "Reconnect now"}
								</Button>
								{state === "error" ? (
									<Button
										icon="file-text"
										onClick={() =>
											go(`/machines/${encodeURIComponent(machine)}/logs`)
										}
									>
										Open machine logs
									</Button>
								) : null}
							</div>
						) : null}
					</div>
				</div>
			) : null}
		</section>
	);
}
