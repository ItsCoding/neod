import type { DeviceInfo, TerminalSession } from "@neo/shared";
import clsx from "clsx";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { isOffline, type SessionGroup } from "./groups";
import { dotKind } from "./TabStrip";
import { useTerminalWindow } from "./useTerminalWindow";
import { useVsCodeActions, useVsCodeFeature, useVsCodeStatus } from "./vscode";
import {
	FEATURE_OFF_REASON,
	NOT_CONNECTED_REASON,
	vscodeMenuState,
} from "./vscode-model";

/**
 * The session VS Code starts from: the most recently active one that runs on a machine neo can reach and that this device
 * controls (VS Code is started on the machine of a session, by its controller). A session on a saved server counts only
 * when there is no other: there VS Code is off until the server's switch.
 */
export function vsCodeSession(
	groups: readonly SessionGroup[],
	device: DeviceInfo,
): TerminalSession | undefined {
	const newest = (server: boolean) =>
		groups
			.flatMap((group) =>
				isOffline(group) || (group.kind === "server") !== server
					? []
					: group.sessions,
			)
			.filter((s) => s.state === "running" && dotKind(s, device) === "here")
			.sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
	return newest(false) ?? newest(true);
}

function Tile({
	label,
	note,
	disabled = false,
	onClick,
}: {
	label: string;
	/** Under the label: why the tile cannot be used, or how far it is. */
	note?: string | null;
	disabled?: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			className={clsx("trm-tile", disabled && "is-off")}
			aria-disabled={disabled}
			title={note ?? undefined}
			onClick={disabled ? undefined : onClick}
		>
			<span className="trm-tile-i">
				<Icon name="code" />
			</span>
			<span className="trm-tile-t">
				<b>{label}</b>
				{note ? <small>{note}</small> : null}
			</span>
		</button>
	);
}

/** VS Code of a session of this device: "In neo (web)" of the toolbar's menu, with the same reasons and toasts. */
function VsCodeTileFor({ session }: { session: TerminalSession }) {
	const featureOn = useVsCodeFeature();
	const status = useVsCodeStatus(session.id, featureOn);
	const { openInNeo } = useVsCodeActions(session.id);
	const state = vscodeMenuState({
		featureOn,
		live: true,
		role: "controller",
		status: status.data,
		statusFailed: status.isError,
	});
	const disabled = state.button.disabled || state.inNeo.disabled;
	const note =
		state.button.reason ??
		state.inNeo.reason ??
		(state.inNeo.running ? "running" : state.inNeo.busy ? "starting…" : null);
	return (
		<Tile
			label="VS Code"
			note={note}
			disabled={disabled}
			onClick={() => void openInNeo()}
		/>
	);
}

function VsCodeTile({ session }: { session: TerminalSession | undefined }) {
	const featureOn = useVsCodeFeature();
	if (session) return <VsCodeTileFor session={session} />;
	return (
		<Tile
			label="VS Code"
			note={featureOn ? NOT_CONNECTED_REASON : FEATURE_OFF_REASON}
			disabled
			onClick={() => {}}
		/>
	);
}

/** A row of the start screen (native UI spec 9.4): New session with options, Files (the Files app) and VS Code. */
export function WelcomeTiles({
	groups,
	device,
}: {
	groups: readonly SessionGroup[];
	device: DeviceInfo;
}) {
	const win = useTerminalWindow();
	return (
		<section className="trm-tiles" aria-label="Start">
			<NavLink href={win.href("/terminal/new")} className="trm-tile">
				<span className="trm-tile-i">
					<Icon name="plus" />
				</span>
				<span className="trm-tile-t">
					<b>New session with options…</b>
				</span>
			</NavLink>
			<NavLink href="/files" className="trm-tile">
				<span className="trm-tile-i">
					<Icon name="folder" />
				</span>
				<span className="trm-tile-t">
					<b>Files</b>
				</span>
			</NavLink>
			<VsCodeTile session={vsCodeSession(groups, device)} />
		</section>
	);
}
