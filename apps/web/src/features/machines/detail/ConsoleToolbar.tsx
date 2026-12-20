import { Button } from "@/components/ui/button";
import { Kebab, Menu, type MenuItem } from "@/components/ui/menu";
import { Segmented } from "@/components/ui/segmented";
import { StatusDot, type StatusKind } from "@/components/ui/status-dot";
import {
	functionKey,
	HELPER_KEYS,
	type HelperKey,
	type KeySpec,
} from "@/features/machines/console/keys";
import type { ConsoleState } from "@/features/machines/console/useVnc";
import { useIsDesktop } from "@/lib/hooks";

/** What the toolbar needs to offer inside a desktop window. */
export type WindowScreen = {
	/** The console is on its full-window screen: the button leaves it. On the tab the button opens that screen. */
	fill: boolean;
	onFill: () => void;
	fullscreen: boolean;
	onFullscreen: () => void;
	captured: boolean;
	onCapture: () => void;
};

/** On the phone in the native shell the full-screen button opens the full-screen console; on it, the same button leaves. */
export type PhoneScreen = {
	full: boolean;
	onToggle: () => void;
};

const STATUS: Record<ConsoleState, [StatusKind, string]> = {
	live: ["running", "Connected"],
	connecting: ["info", "Connecting…"],
	reconnecting: ["warn", "Reconnecting…"],
	expired: ["stopped", "Signed out"],
	forbidden: ["error", "Refused"],
	stopped: ["stopped", "Not running"],
	error: ["error", "Disconnected"],
	paused: ["stopped", "Disconnected"],
};

const MENU_KEYS: [string, HelperKey][] = [
	["Esc", "Esc"],
	["Tab", "Tab"],
	["Windows key", "Win"],
	["Home", "Home"],
	["End", "End"],
	["Page up", "PageUp"],
	["Page down", "PageDown"],
	["Delete", "Delete"],
];

const keysMenu = (send: (keys: KeySpec[]) => void): MenuItem[] => [
	{ heading: "Keys" },
	...MENU_KEYS.map(([label, key]) => ({
		label,
		onSelect: () => send([HELPER_KEYS[key]]),
	})),
	{ divider: true },
	{ heading: "Function keys" },
	...Array.from({ length: 12 }, (_, i) => ({
		label: `F${i + 1}`,
		onSelect: () => send([functionKey(i + 1)]),
	})),
];

/**
 * The bar above the screen: connection status on the left, the actions on the right. Below 720 px the labels fold
 * away (CSS) and the keyboard button opens the helper key bar.
 */
export function ConsoleToolbar({
	state,
	scale,
	keysOpen,
	onScale,
	onCad,
	onPaste,
	onSendClipboard,
	onKeys,
	onFullscreen,
	onKeyboard,
	onReconnect,
	inWindow,
	phoneScreen,
}: {
	state: ConsoleState;
	/** Set inside a desktop window: "Fill window" is the main screen action, "Full screen" the second (spec 9.7). */
	inWindow?: WindowScreen;
	/** Set on the phone in the native shell: the full-screen button opens the app's own full-screen console. */
	phoneScreen?: PhoneScreen;
	scale: boolean;
	keysOpen: boolean;
	onScale: (fit: boolean) => void;
	onCad: () => void;
	onPaste: () => void;
	/** Set only where the browser may read the clipboard and the machine has the channel; otherwise the button is not shown. */
	onSendClipboard: (() => void) | null;
	onKeys: (keys: KeySpec[]) => void;
	onFullscreen: () => void;
	onKeyboard: () => void;
	onReconnect: () => void;
}) {
	const [kind, label] = STATUS[state];
	const live = state === "live";
	const desktop = useIsDesktop();
	const reconnect =
		state === "error" || state === "reconnecting" ? (
			<Button
				size="sm"
				icon="restart"
				aria-label="Reconnect"
				onClick={onReconnect}
			>
				<span>Reconnect</span>
			</Button>
		) : null;
	const fullscreen = inWindow ? (
		<>
			{inWindow.fill ? (
				<Button
					size="sm"
					icon="minimize"
					aria-label="Exit fill"
					onClick={inWindow.onFill}
				>
					<span>Exit</span>
				</Button>
			) : (
				<Button
					size="sm"
					iconOnly
					icon="maximize"
					aria-label="Fill window"
					onClick={inWindow.onFill}
				/>
			)}
			<Menu
				label="Screen options"
				items={[
					{ heading: "Screen" },
					{
						label: "Fill window",
						icon: "maximize",
						checked: inWindow.fill,
						onSelect: inWindow.onFill,
					},
					{
						label: "Full screen",
						icon: "monitor",
						kbd: "Alt Shift F",
						checked: inWindow.fullscreen,
						disabled: !live,
						onSelect: inWindow.onFullscreen,
					},
					{ divider: true },
					{
						label: "Capture keyboard",
						icon: "keyboard",
						checked: inWindow.captured,
						onSelect: inWindow.onCapture,
					},
				]}
				trigger={
					<Button
						size="sm"
						iconOnly
						icon="chevron-down"
						aria-label="Screen options"
					/>
				}
			/>
		</>
	) : phoneScreen ? (
		phoneScreen.full ? (
			<Button
				size="sm"
				icon="minimize"
				aria-label="Exit full screen"
				onClick={phoneScreen.onToggle}
			>
				<span>Exit</span>
			</Button>
		) : (
			<Button
				size="sm"
				iconOnly
				icon="maximize"
				disabled={!live}
				aria-label="Full screen"
				onClick={phoneScreen.onToggle}
			/>
		)
	) : (
		<Button
			size="sm"
			iconOnly
			icon="maximize"
			disabled={!live}
			aria-label="Fullscreen"
			onClick={onFullscreen}
		/>
	);
	return (
		<div className="mch-ctool">
			<div className="mch-cstat" role="status">
				<StatusDot kind={kind} />
				<b>{label}</b>
				{inWindow?.captured ? (
					<span className="mch-captured">
						Keyboard captured, press Ctrl+Alt to release
					</span>
				) : null}
			</div>
			{desktop ? (
				<div className="mch-cacts">
					<Segmented
						label="Scale mode"
						options={[
							{ value: "fit", label: "Fit" },
							{ value: "1:1", label: "1:1" },
						]}
						value={scale ? "fit" : "1:1"}
						onValueChange={(value) => onScale(value === "fit")}
					/>
					<span className="mch-sep" />
					<Button
						size="sm"
						icon="keyboard"
						disabled={!live}
						aria-label="Ctrl+Alt+Del"
						onClick={onCad}
					>
						<span>Ctrl+Alt+Del</span>
					</Button>
					<Menu
						label="Keys"
						items={keysMenu(onKeys)}
						trigger={
							<Button size="sm" disabled={!live} aria-label="Keys">
								<span>Keys</span>
							</Button>
						}
					/>
					<Button
						size="sm"
						iconOnly
						icon="clipboard"
						disabled={!live}
						aria-label="Paste text into the guest"
						onClick={onPaste}
					/>
					{onSendClipboard ? (
						<Button
							size="sm"
							icon="send"
							aria-label="Send clipboard to the machine"
							disabled={!live}
							onClick={onSendClipboard}
						>
							<span>Send clipboard to the machine</span>
						</Button>
					) : null}
					{reconnect}
					{fullscreen}
				</div>
			) : (
				<div className="mch-cacts">
					{reconnect}
					<Button
						size="sm"
						iconOnly
						icon="keyboard"
						aria-label="Show helper keys"
						aria-pressed={keysOpen}
						disabled={!live}
						onClick={onKeyboard}
					/>
					{fullscreen}
					<Kebab
						label="More console actions"
						items={[
							{
								label: "Ctrl+Alt+Del",
								icon: "keyboard",
								disabled: !live,
								onSelect: onCad,
							},
							{
								label: "Paste text…",
								icon: "clipboard",
								disabled: !live,
								onSelect: onPaste,
							},
							...(onSendClipboard
								? [
										{
											label: "Send clipboard to the machine",
											icon: "send" as const,
											disabled: !live,
											onSelect: onSendClipboard,
										},
									]
								: []),
							{ divider: true },
							{ heading: "Scale" },
							{
								label: "Fit to window",
								checked: scale,
								onSelect: () => onScale(true),
							},
							{
								label: "1:1 (pan)",
								checked: !scale,
								onSelect: () => onScale(false),
							},
							{ divider: true },
							...keysMenu(onKeys).map((item) =>
								"disabled" in item || "label" in item
									? { ...item, disabled: !live }
									: item,
							),
						]}
					/>
				</div>
			)}
		</div>
	);
}
