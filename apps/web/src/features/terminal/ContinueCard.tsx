import type { DeviceInfo, TerminalSession } from "@neo/shared";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { ago } from "@/lib/ago";
import { useTerminalWindow } from "./useTerminalWindow";

/**
 * The session to offer under "Continue where you left off": the most recently active running session that
 * another device is attached to. (The contract does not say which device was active last, so this is the
 * closest honest signal.)
 */
export function continueCandidate(
	sessions: readonly TerminalSession[],
	device: DeviceInfo,
): TerminalSession | undefined {
	return sessions
		.filter(
			(s) =>
				s.state === "running" &&
				s.controller !== null &&
				s.controller.device.id !== device.id,
		)
		.sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
}

export function ContinueCard({
	session,
	title,
	now,
	targetLabel,
}: {
	session: TerminalSession;
	title: string;
	now: number;
	targetLabel: string;
}) {
	const at = `/terminal/${session.id}`;
	const win = useTerminalWindow();
	return (
		<section className="trm-cont" aria-label="Continue where you left off">
			<div className="trm-cont-top">
				<span className="trm-eyebrow">
					<Icon name="restart" size="xs" />
					Continue where you left off
				</span>
				<span className="trm-tchip">{targetLabel}</span>
			</div>
			<div className="trm-cont-t">{title}</div>
			{session.paneCommand ? (
				<div className="trm-cont-cmd mono">
					<span>{session.paneCommand}</span>
				</div>
			) : null}
			<div className="trm-cont-s">
				Attached on <b>{session.controller?.device.label}</b> · active{" "}
				{ago(session.lastActivityAt, now)}
			</div>
			<div className="trm-cont-b">
				<NavLink
					href={win.href(`${at}?takeover=true`)}
					className="btn btn-primary btn-lg"
				>
					<Icon name="arrow-down" size="sm" />
					<span>Take over here</span>
				</NavLink>
				<NavLink href={win.href(`${at}?mode=mirror`)} className="btn btn-lg">
					<Icon name="eye" size="sm" />
					<span>Mirror</span>
				</NavLink>
			</div>
		</section>
	);
}
