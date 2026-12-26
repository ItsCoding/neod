import type { TerminalRole } from "@neo/shared";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Menu, type MenuItem } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import { VsCodeComputerDialog } from "./VsCodeComputerDialog";
import { useVsCodeActions, useVsCodeFeature, useVsCodeStatus } from "./vscode";
import { vscodeMenuState } from "./vscode-model";

/**
 * "Open in VS Code" for one session: the editor in neo (web) and the owner's own VS Code on this computer (a vscode://
 * link, Remote-SSH), as the entries of a menu. An entry that cannot be used says why, right under it.
 */
export function useVsCodeMenu(
	sessionId: string,
	role: TerminalRole | null,
	/** The socket is up and has said hello. */
	live: boolean,
): {
	featureOn: boolean;
	/** Set when nothing can be offered at all. */
	off: string | undefined;
	items: MenuItem[];
	/** The window for this computer's VS Code: drawn outside the menu, which closes before it. */
	dialog: ReactNode;
} {
	const featureOn = useVsCodeFeature();
	const status = useVsCodeStatus(sessionId, featureOn && live);
	const { openInNeo, stop } = useVsCodeActions(sessionId);
	const [computerOpen, setComputerOpen] = useState(false);
	const state = vscodeMenuState({
		featureOn,
		live,
		role,
		status: status.data,
		statusFailed: status.isError,
	});

	const items: MenuItem[] = [{ heading: "Open in VS Code" }];
	items.push({
		label: "In neod (web)",
		icon: "globe",
		disabled: state.inNeo.disabled,
		right: state.inNeo.running
			? "running"
			: state.inNeo.busy
				? "starting…"
				: undefined,
		onSelect: () => void openInNeo(),
	});
	if (state.inNeo.reason) items.push({ heading: state.inNeo.reason });
	items.push({
		label: "On this computer (VS Code)",
		icon: "monitor",
		disabled: state.computer.disabled,
		onSelect: () => setComputerOpen(true),
	});
	if (state.computer.reason && state.computer.reason !== state.inNeo.reason)
		items.push({ heading: state.computer.reason });
	if (state.stop.visible) {
		items.push({ divider: true });
		items.push({
			label: "Stop VS Code server",
			icon: "stop",
			danger: true,
			disabled: state.stop.disabled,
			onSelect: () => void stop(),
		});
	}

	return {
		featureOn,
		off: state.button.disabled
			? (state.button.reason ?? "VS Code is not available")
			: undefined,
		items,
		dialog:
			computerOpen && status.data ? (
				<VsCodeComputerDialog
					sessionId={sessionId}
					status={status.data}
					onClose={() => setComputerOpen(false)}
				/>
			) : null,
	};
}

/**
 * The toolbar's "VS Code" button next to Files, with that menu. It is disabled only when nothing can be offered, and its
 * tooltip says why. (The phone has the same entries in its header's "More" menu.)
 */
export function VsCodeMenu({
	sessionId,
	role,
	live,
	hideWhenOff = false,
}: {
	sessionId: string;
	role: TerminalRole | null;
	live: boolean;
	/** No button at all while the feature is off. */
	hideWhenOff?: boolean;
}) {
	const { featureOn, off, items, dialog } = useVsCodeMenu(
		sessionId,
		role,
		live,
	);

	if (hideWhenOff && !featureOn) return null;

	const button = (
		<Button
			variant="ghost"
			size="sm"
			icon="code"
			iconRight="chevron-down"
			aria-label="Open in VS Code"
			aria-haspopup="menu"
			disabled={off !== undefined}
		>
			VS Code
		</Button>
	);
	if (off !== undefined) {
		return (
			<Tip text={off}>
				{/* a disabled button takes no hover: the wrapper carries the tooltip */}
				<span className="trm-vsc-off">
					{button}
					<span className="sr-only">{off}</span>
				</span>
			</Tip>
		);
	}

	return (
		<>
			<Menu
				align="start"
				label="Open in VS Code"
				items={items}
				trigger={button}
			/>
			{dialog}
		</>
	);
}
