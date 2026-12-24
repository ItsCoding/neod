import type { DeviceInfo, TerminalSession } from "@neo/shared";
import { colourMark } from "@/components/colour";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Dialog } from "@/components/ui/dialog";
import { useTargetColours } from "./servers/queries";
import { useSessionTitles } from "./session-info";
import { dotKind, SilentMark, StateDot } from "./TabStrip";
import { useTerminalWindow } from "./useTerminalWindow";

/** The phone's session list as a bottom sheet: pick a session to open it here. */
export function SessionSwitcher({
	open,
	onOpenChange,
	currentId,
	sessions,
	device,
	onOpen,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	currentId: string;
	/** Undefined while the list loads. */
	sessions: readonly TerminalSession[] | undefined;
	device: DeviceInfo;
	onOpen: (id: string) => void;
}) {
	const win = useTerminalWindow();
	const titleOf = useSessionTitles(sessions);
	const colourOf = useTargetColours(open ? sessions : undefined);
	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			title="Sessions"
			subtitle="They keep running when you leave them"
			icon="terminal"
		>
			<ul className="trm-switch">
				{sessions?.map((session) => (
					<li key={session.id}>
						<button
							type="button"
							className="trm-switch-i"
							aria-current={session.id === currentId ? "true" : undefined}
							onClick={() => {
								onOpen(session.id);
								onOpenChange(false);
							}}
							{...colourMark(colourOf(session.target))}
						>
							{colourOf(session.target) &&
							session.answering?.state === "silent" ? (
								<SilentMark />
							) : (
								<StateDot kind={dotKind(session, device)} />
							)}
							<span className="trm-switch-n">
								<b>{titleOf(session).name}</b>
								<small>
									{titleOf(session).subtitle ??
										session.paneCommand ??
										session.cwd}
								</small>
							</span>
						</button>
					</li>
				))}
			</ul>
			<div className="trm-switch-f">
				<NavLink href={win.href("/terminal/new")} className="btn btn-sm">
					<Icon name="plus" size="sm" />
					<span>New session</span>
				</NavLink>
				<NavLink href={win.href("/terminal/sessions")} className="btn btn-sm">
					<Icon name="list" size="sm" />
					<span>All sessions</span>
				</NavLink>
			</div>
		</Dialog>
	);
}
