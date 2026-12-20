import { type ReactNode, type Ref, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import {
	type ConsoleState,
	ConsoleView,
} from "@/features/machines/console/ConsoleView";
import type { VncControls } from "@/features/machines/console/useVnc";
import "@/features/machines/machines.css";
import type { ConsoleSlotContext } from "./AssistantPage";
import { useAssistantApi } from "./api";
import {
	canHandBack,
	canStop,
	canTakeOver,
	isViewOnly,
	modeText,
	showsAgentMarker,
} from "./console-control";
import { Glyph } from "./icons";
import { useConsoleOverlay } from "./useConsoleOverlay";
import "./console.css";

/** What the pane hands to the screen it shows (the real one is `ConsoleView`; the demo and the tests bring their own). */
export type ScreenProps = {
	machine: string;
	/** noVNC sends nothing to the machine while this is on: the Assistant drives, or no run is active. */
	viewOnly: boolean;
	/** A run is active, so the machine is running: a "not running" answer is the server catching up. */
	expectRunning: boolean;
	controls: Ref<VncControls>;
	onState(state: ConsoleState): void;
};

const CONNECTION: Record<ConsoleState, string> = {
	live: "Live",
	connecting: "Connecting",
	reconnecting: "Reconnecting",
	expired: "Signed out",
	forbidden: "Refused",
	stopped: "Not running",
	error: "Unavailable",
	paused: "Disconnected",
};

const defaultScreen = (props: ScreenProps) => (
	<ConsoleView
		key={props.machine}
		machine={props.machine}
		viewOnly={props.viewOnly}
		expectRunning={props.expectRunning}
		controls={props.controls}
		onState={props.onState}
	/>
);

/** The slot function the page takes: `renderConsole={renderConsolePane}`. */
export const renderConsolePane = (context: ConsoleSlotContext): ReactNode => (
	<ConsolePane {...context} />
);

/**
 * The console pane of the Assistant: the live screen of the machine the run works on (the existing noVNC console, with a
 * one-time ticket for every connection), view only while the Assistant drives or no run is active and interactive only while
 * the owner holds control, the Assistant's last action as an overlay, and one strip that says who holds the console. The
 * strip, the shell's header and the page's buttons all read the run's state; the pane keeps no state of its own about it.
 */
export function ConsolePane({
	machine,
	mode,
	run,
	phone,
	takeOver,
	handBack,
	stop,
	renderScreen = defaultScreen,
}: ConsoleSlotContext & { renderScreen?(props: ScreenProps): ReactNode }) {
	const api = useAssistantApi();
	const go = useGo();
	const wrap = useRef<HTMLDivElement>(null);
	const controls = useRef<VncControls>(null);
	const [connection, setConnection] = useState<ConsoleState>("connecting");
	const viewOnly = isViewOnly(mode);
	const text = modeText(mode, machine);
	const overlay = useConsoleOverlay({
		wrap,
		mode,
		machine,
		action: run.lastAction,
		steps: run.steps,
		shotUrl: (id) => api.shotUrl(id),
	});

	// The owner takes over: the keyboard goes to the machine at once.
	useEffect(() => {
		if (mode === "owner") controls.current?.focus();
	}, [mode]);

	const live = connection === "live";
	const canSendKeys = mode === "owner" && live;

	return (
		<div
			className={`asst-con is-${mode}`}
			data-mode={mode}
			data-view-only={viewOnly}
		>
			<div className="asst-con-head">
				{machine ? (
					<>
						<span className="asst-con-name">{machine}</span>
						<span className="asst-con-state" data-live={live}>
							<i className="asst-con-dot" />
							{CONNECTION[connection]}
						</span>
					</>
				) : (
					<span className="asst-con-name is-none">No machine</span>
				)}
				<span className="asst-con-sp" />
				{machine ? (
					<button
						type="button"
						className="asst-con-link"
						onClick={() => go(`/machines/${encodeURIComponent(machine)}`)}
					>
						Open in Machines
						<Icon name="external-link" size="xs" />
					</button>
				) : null}
				<button
					type="button"
					className="asst-con-btn"
					disabled={!canSendKeys}
					title={
						canSendKeys
							? "Send Ctrl+Alt+Del to the machine"
							: "Take over first to send keys to the machine"
					}
					onClick={() => controls.current?.sendCtrlAltDel()}
				>
					<Icon name="keyboard" />
					<span className="lbl">Ctrl+Alt+Del</span>
				</button>
			</div>

			<div className="asst-con-mode" role="status" aria-live="polite">
				{mode === "owner" || mode === "handing-back" ? (
					<Glyph name="pointer" size="sm" />
				) : (
					<i className="asst-con-ring" />
				)}
				<b>{text.title}</b>
				<span className="hint">{text.hint}</span>
				{phone && (canTakeOver(mode) || canHandBack(mode) || canStop(mode)) ? (
					<span className="asst-con-acts">
						{canTakeOver(mode) ? (
							<button
								type="button"
								className="asst-con-btn"
								onClick={() => void takeOver()}
							>
								Take over
							</button>
						) : null}
						{canHandBack(mode) ? (
							<button
								type="button"
								className="asst-con-btn is-primary"
								onClick={() => void handBack()}
							>
								Hand back
							</button>
						) : null}
						{canStop(mode) ? (
							<button type="button" className="asst-con-btn" onClick={stop}>
								Stop
							</button>
						) : null}
					</span>
				) : null}
			</div>

			<div className="asst-con-wrap" ref={wrap}>
				{machine ? (
					renderScreen({
						machine,
						viewOnly,
						expectRunning: showsAgentMarker(mode),
						controls,
						onState: setConnection,
					})
				) : (
					<div className="asst-con-none">
						<Icon name="monitor" size="xl" />
						<span className="t">No machine in this run yet</span>
						<span>
							When the Assistant works inside a machine, its screen appears
							here.
						</span>
					</div>
				)}
				{overlay.marker ? (
					<div className="asst-con-ovl" aria-hidden="true">
						<div
							className={`asst-con-mk${overlay.marker.dim ? " is-dim" : ""}`}
							style={{
								transform: `translate(${overlay.marker.left}px, ${overlay.marker.top}px)`,
							}}
						>
							<div className="asst-con-mk-ring" />
							{overlay.chip ? (
								<div
									className={`asst-con-chip${overlay.chip.on ? " is-on" : ""}${overlay.marker.flipLeft ? " is-left" : ""}${overlay.marker.flipUp ? " is-up" : ""}`}
								>
									{overlay.chip.text}
								</div>
							) : null}
						</div>
					</div>
				) : null}
				{mode === "owner" && live ? (
					<div className="asst-con-hint">Click the screen, then type</div>
				) : null}
			</div>

			{showsAgentMarker(mode) ? (
				<div className="asst-con-foot">
					<span className="t" title={overlay.last?.text}>
						<span>Last action:</span> {overlay.last?.text ?? "none yet"}
					</span>
					<span className="ago">{overlay.last?.ago ?? ""}</span>
				</div>
			) : null}
		</div>
	);
}
