import type { TerminalRole } from "@neo/shared";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Menu, type MenuItem } from "@/components/ui/menu";
import { Tip } from "@/components/ui/tooltip";
import { VsCodeComputerDialog } from "./VsCodeComputerDialog";
import { useVsCodeActions, useVsCodeFeature, useVsCodeStatus } from "./vscode";
import { vscodeMenuState } from "./vscode-model";

/**
 * "Open in VS Code" next to Files: a dropdown with the editor in neo (web) and the owner's own VS Code on this computer
 * (a vscode:// link, Remote-SSH). An entry that cannot be used says why, right under it; the button is disabled only
 * when nothing can be offered, and its tooltip says why.
 */
export function VsCodeMenu({
	sessionId,
	role,
	live,
	iconOnly = false,
	hideWhenOff = false,
}: {
	sessionId: string;
	role: TerminalRole | null;
	/** The socket is up and has said hello. */
	live: boolean;
	/** The phone header's button: the code icon alone. */
	iconOnly?: boolean;
	/** No button at all while the feature is off (the phone header is crowded). */
	hideWhenOff?: boolean;
}) {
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

	if (hideWhenOff && !featureOn) return null;

	const button = (
		<Button
			variant="ghost"
			size="sm"
			icon="code"
			iconRight={iconOnly ? undefined : "chevron-down"}
			iconOnly={iconOnly}
			aria-label="Open in VS Code"
			aria-haspopup="menu"
			disabled={state.button.disabled}
			className={iconOnly ? "trm-ph-k" : undefined}
		>
			{iconOnly ? undefined : "VS Code"}
		</Button>
	);
	if (state.button.disabled) {
		return (
			<Tip text={state.button.reason ?? "VS Code is not available"}>
				{/* a disabled button takes no hover: the wrapper carries the tooltip */}
				<span className="trm-vsc-off">
					{button}
					<span className="sr-only">{state.button.reason}</span>
				</span>
			</Tip>
		);
	}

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

	return (
		<>
			<Menu
				align="start"
				label="Open in VS Code"
				items={items}
				trigger={button}
			/>
			{computerOpen && status.data ? (
				<VsCodeComputerDialog
					sessionId={sessionId}
					status={status.data}
					onClose={() => setComputerOpen(false)}
				/>
			) : null}
		</>
	);
}
