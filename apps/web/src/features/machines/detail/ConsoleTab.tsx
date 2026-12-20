import type { Keymap, MachineDetail } from "@neo/shared";
import clsx from "clsx";
import { useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import {
	type ConsoleState,
	ConsoleView,
} from "@/features/machines/console/ConsoleView";
import {
	CLIPBOARD_BANNER,
	clipboardSupported,
	readClipboardForGuest,
} from "@/features/machines/console/clipboard";
import type { KeySpec } from "@/features/machines/console/keys";
import type { VncControls } from "@/features/machines/console/useVnc";
import {
	ConsoleToolbar,
	type PhoneScreen,
	type WindowScreen,
} from "@/features/machines/detail/ConsoleToolbar";
import { PasteDialog } from "@/features/machines/detail/PasteDialog";
import { PhoneConsoleKeys } from "@/features/machines/detail/PhoneConsoleKeys";
import { usePower } from "@/features/machines/useMachines";
import { useAppHost } from "@/features/native/app-host";
import { onResume } from "@/features/native/resume";
import {
	useWindow,
	useWindowFullscreen,
	useWindowKeyboardCaptured,
} from "@/lib/window";

/**
 * The states a console reconnects from when the phone's app comes back: not one that was refused, signed out or stopped for
 * good, and not a paused one (a limit or a hidden window paused it on purpose).
 */
const RECONNECT_ON_RESUME: ReadonlySet<ConsoleState> = new Set<ConsoleState>([
	"live",
	"connecting",
	"reconnecting",
	"error",
]);

/** How long the phone's page was hidden before a console that still says "live" is taken as dropped. */
const RESUME_AFTER_HIDDEN_MS = 30_000;

/** What the stage says while there is nothing to connect to. */
function Idle({ m }: { m: MachineDetail }) {
	const power = usePower();
	const wait = (title: string, text: string) => ({
		icon: "loader" as IconName,
		title,
		text,
		spin: true,
		action: null,
	});
	const view =
		m.busy?.op === "start"
			? wait(
					`Starting ${m.name}…`,
					"Waiting for the guest to draw its first frame. The console connects on its own.",
				)
			: m.state === "stopping"
				? wait("Shutting down…", "A power-off request was sent to the guest.")
				: m.state === "paused" || m.state === "suspended"
					? {
							icon: "pause" as IconName,
							title: "Paused",
							text: "The guest is frozen and uses no CPU. Resume to continue exactly where it stopped.",
							spin: false,
							action: {
								label: "Resume",
								icon: "play" as IconName,
								run: "resume" as const,
							},
						}
					: {
							icon: "power" as IconName,
							title: `${m.name} is ${m.state === "crashed" ? "crashed" : "stopped"}`,
							text: "The screen is dark because the machine is off. Start it to open the console.",
							spin: false,
							action: {
								label: "Start machine",
								icon: "play" as IconName,
								run: "start" as const,
							},
						};
	return (
		<section
			className="mch-stage mch-vnc is-off"
			aria-label={`Screen of ${m.name}`}
			data-state={m.state}
		>
			<div className="mch-ov">
				<div className="mch-ovc">
					<Icon name={view.icon} size="xl" spin={view.spin} />
					<h3>{view.title}</h3>
					<p>{view.text}</p>
					{view.action ? (
						<div className="mch-ovb">
							<Button
								variant="primary"
								icon={view.action.icon}
								onClick={() => void power(m.name, view.action.run)}
							>
								{view.action.label}
							</Button>
						</div>
					) : null}
				</div>
			</div>
		</section>
	);
}

/**
 * What the tab and the full-window screen add in the native shell (spec 9.7). "Fill window" (the phone's "Full screen")
 * opens `/machines/<name>/screen` in the same app: the screen is the console with the window's title bar or the phone's
 * navigation bar and dock out of the way (`ConsoleWindow` makes it immersive), and Exit goes back up to the tab. In a desktop
 * window "Full screen" is the browser's full screen of the window frame. Only Full screen captures the keyboard by itself
 * (the full-window screen just hides the title bar); "Capture keyboard" does so on its own; Ctrl+Alt released together gives
 * the keys back (the window manager's gesture), Esc leaves the screen while the keyboard is not captured, and a click
 * outside the window releases a capture.
 */
function useConsoleScreen(
	state: ConsoleState,
	name: string,
	layout: "page" | "window",
) {
	const win = useWindow();
	const host = useAppHost();
	const go = useGo();
	const fullscreen = useWindowFullscreen();
	const captured = useWindowKeyboardCaptured();
	const winRef = useRef(win);
	winRef.current = win;
	const hostRef = useRef(host);
	hostRef.current = host;
	const inWindow = win !== null;
	/** On the full-window screen (`/machines/<name>/screen`); the tab itself never fills. */
	const fill = layout === "window";
	const screenHref = `/machines/${encodeURIComponent(name)}/screen`;
	const exit = () => hostRef.current?.back();

	// The browser's full screen hides the title bar, too (the screen has done so already through `useImmersive`).
	useEffect(() => {
		if (!inWindow || fill || !fullscreen) return;
		winRef.current?.setChromeless(true);
		return () => winRef.current?.setChromeless(false);
	}, [inWindow, fill, fullscreen]);

	// Full screen captures the keyboard and, where the browser has Keyboard Lock (Chromium), takes Esc and friends too.
	useEffect(() => {
		if (!inWindow || !fullscreen) return;
		winRef.current?.setKeyboardCapture(true);
		const keyboard = (
			navigator as Navigator & {
				keyboard?: { lock?: () => Promise<void>; unlock?: () => void };
			}
		).keyboard;
		void keyboard?.lock?.().catch(() => {});
		return () => {
			keyboard?.unlock?.();
			winRef.current?.setKeyboardCapture(false);
		};
	}, [inWindow, fullscreen]);

	// Esc leaves the screen unless the keyboard is captured (then Esc is the guest's); an open dialog or menu keeps it.
	useEffect(() => {
		if (!fill || captured) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			if (document.querySelector("[role='dialog'], [role='menu']")) return;
			if (winRef.current && !winRef.current.focused) return;
			event.preventDefault();
			event.stopPropagation();
			hostRef.current?.back();
		};
		document.addEventListener("keydown", onKey, true);
		return () => document.removeEventListener("keydown", onKey, true);
	}, [fill, captured]);

	// A scrolled window body would carry the filled screen away with it.
	const ref = useRef<HTMLElement | null>(null);
	useEffect(() => {
		if (fill) ref.current?.closest(".wm-body")?.scrollTo?.(0, 0);
	}, [fill]);

	const screen: WindowScreen | undefined = inWindow
		? {
				fill,
				onFill: fill ? exit : () => go(screenHref),
				fullscreen,
				onFullscreen: () => winRef.current?.toggleFullscreen(),
				captured,
				onCapture: () => winRef.current?.setKeyboardCapture(!captured),
			}
		: undefined;
	const phoneScreen: PhoneScreen | undefined =
		host?.kind === "phone"
			? { full: fill, onToggle: fill ? exit : () => go(screenHref) }
			: undefined;
	return { screen, phoneScreen, fill, ref };
}

/** The Console tab: the noVNC screen of a running machine with its toolbar, or a Start button when it is off. */
export function ConsoleTab({
	m,
	layout = "page",
}: {
	m: MachineDetail;
	/** `window`: the screen grows to the height of its window (the console window). */
	layout?: "page" | "window";
}) {
	const controls = useRef<VncControls>(null);
	const [state, setState] = useState<ConsoleState>("connecting");
	const [scale, setScale] = useState(true);
	const [keysOpen, setKeysOpen] = useState(false);
	const [landscapeHint, setLandscapeHint] = useState(true);
	const [dialog, setDialog] = useState<"paste" | "cad" | null>(null);
	const toast = useToast();
	const { screen, phoneScreen, fill, ref } = useConsoleScreen(
		state,
		m.name,
		layout,
	);
	const host = useAppHost();
	const onPhone = host?.kind === "phone";
	const hostRef = useRef(host);
	hostRef.current = host;
	const stateRef = useRef(state);
	stateRef.current = state;
	// iOS drops the web sockets of a backgrounded app: when it is back, a console that was or should be connected connects
	// again. Only on the phone: a desktop window keeps its socket across tab switches (and a minimized window's console
	// stays paused), so nothing there reconnects on its own.
	// A console that still reads "live" is left alone after a short trip to another app (its socket usually survived): only
	// after it was hidden for RESUME_AFTER_HIDDEN_MS is it taken as dead. One that is not live connects again at once.
	useEffect(() => {
		if (!onPhone) return;
		let hiddenAt: number | null = null;
		const onVisibility = () => {
			if (document.visibilityState === "hidden") hiddenAt = Date.now();
		};
		document.addEventListener("visibilitychange", onVisibility);
		const stopResume = onResume(() => {
			if (!hostRef.current?.visible) return;
			const state = stateRef.current;
			if (!RECONNECT_ON_RESUME.has(state)) return;
			const away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
			hiddenAt = null;
			if (state === "live" && away < RESUME_AFTER_HIDDEN_MS) return;
			controls.current?.retry();
		});
		return () => {
			document.removeEventListener("visibilitychange", onVisibility);
			stopResume();
		};
	}, [onPhone]);

	if (m.state !== "running") {
		return (
			<section className="mch-console">
				<Idle m={m} />
				<p className="mch-chint only-desktop">
					Start the machine to use its console.
				</p>
			</section>
		);
	}

	// The running machine has the channel when the saved setting is not waiting for a restart.
	const hasChannel = m.clipboard !== m.pendingRestart.includes("clipboard");
	const canSendClipboard = hasChannel && clipboardSupported();
	// Only ever called from a click: the console never reads the local clipboard by itself.
	async function sendClipboard() {
		const read = await readClipboardForGuest();
		if (!read.ok) {
			toast(read.message, { kind: "error" });
			return;
		}
		controls.current?.clipboard.push(read.text);
		toast(`Clipboard sent to ${m.name}`, { kind: "success" });
	}
	const send = (keys: KeySpec[]) => controls.current?.sendKeys(keys);
	const sendCad = () => controls.current?.sendCtrlAltDel();
	return (
		<section
			ref={ref}
			className={clsx(
				"mch-console",
				layout === "window" && "is-window",
				fill && "is-fill",
			)}
		>
			{fill ? <div className="mch-reveal" aria-hidden="true" /> : null}
			<ConsoleToolbar
				inWindow={screen}
				phoneScreen={phoneScreen}
				state={state}
				scale={scale}
				keysOpen={keysOpen}
				onScale={(fit) => {
					setScale(fit);
					controls.current?.setScale(fit);
				}}
				// Most Linux systems restart at once on this combination; anything else gets it without asking.
				onCad={() => (m.os.family === "linux" ? setDialog("cad") : sendCad())}
				onPaste={() => setDialog("paste")}
				onSendClipboard={canSendClipboard ? () => void sendClipboard() : null}
				onKeys={send}
				onFullscreen={() => controls.current?.fullscreen()}
				onKeyboard={() => {
					setKeysOpen(!keysOpen);
					if (!keysOpen) controls.current?.focus();
				}}
				onReconnect={() => controls.current?.retry()}
			/>
			{landscapeHint ? (
				<div className="mch-landscape only-phone">
					<Icon name="smartphone" />
					<span>Rotate your phone for a bigger screen.</span>
					<button
						type="button"
						aria-label="Dismiss"
						onClick={() => setLandscapeHint(false)}
					>
						<Icon name="x" size="sm" />
					</button>
				</div>
			) : null}
			<div className="mch-stagewrap">
				<ConsoleView
					machine={m.name}
					controls={controls}
					onState={setState}
					expectRunning
				/>
			</div>
			{keysOpen ? (
				<PhoneConsoleKeys onKeys={send} disabled={state !== "live"} />
			) : null}
			{clipboardSupported() ? null : (
				<Banner kind="info">{CLIPBOARD_BANNER}</Banner>
			)}
			<p className="mch-chint only-desktop">
				Click inside the screen to capture the keyboard. The console runs over
				the neod web socket; nothing else of the machine is exposed.
			</p>
			{dialog === "paste" ? (
				<PasteDialog
					machine={m.name}
					keymap={m.keymap}
					onClose={() => setDialog(null)}
					onSend={(text: string, layout: Keymap) =>
						controls.current?.typeText(text, layout) ??
						Promise.resolve({ sent: 0, unsupported: [] })
					}
				/>
			) : null}
			{dialog === "cad" ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => {
						if (!open) setDialog(null);
					}}
					title="Send Ctrl+Alt+Del?"
					message={`Most Linux systems restart immediately when they receive this key combination, and ${m.name} may do the same.`}
					confirmLabel="Send and restart"
					onConfirm={() => {
						sendCad();
						setDialog(null);
					}}
				/>
			) : null}
		</section>
	);
}
