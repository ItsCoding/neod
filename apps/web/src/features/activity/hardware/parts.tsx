import type { HardwareFacts, HardwareLive } from "@neo/shared";
import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";
import type { HwRange } from "./HwChart";

/** What every section of the Hardware tab gets. */
export type SectionProps = {
	/** The newest reading, null before the first. */
	live: HardwareLive | null;
	/** The readings of the last minutes, for the "Live" range. */
	recent: HardwareLive[];
	facts: HardwareFacts | undefined;
	range: HwRange;
	timeZone?: string;
};

/** Why a source has no numbers (a sentence the server wrote), or null when it answers or is not known yet. */
export function sourceReason(
	facts: HardwareFacts | undefined,
	name: string,
): string | null {
	const status = facts?.sources[name];
	if (!status || status.ok) return null;
	return status.reason ?? "This source gives no numbers on this host.";
}

/** The sections of the Hardware page in order, with the anchor each one has: the jump chips follow them. */
export const HW_SECTIONS = [
	{ id: "hw-cpu", label: "CPU" },
	{ id: "hw-power", label: "Power" },
	{ id: "hw-gpu", label: "GPU" },
	{ id: "hw-memory", label: "Memory" },
	{ id: "hw-disk", label: "Disk and shares" },
	{ id: "hw-network", label: "Network" },
] as const;

/** A section whose source is absent shows its one-line explanation, never an error. */
export function HwSection({
	id,
	title,
	subtitle,
	reason,
	actions,
	children,
}: {
	/** The anchor the jump chips scroll to (one of `HW_SECTIONS`). */
	id: (typeof HW_SECTIONS)[number]["id"];
	title: string;
	subtitle?: string;
	reason?: string | null;
	actions?: ReactNode;
	children: ReactNode;
}) {
	return (
		<div id={id} className="hw-anchor">
			<Card title={title} subtitle={subtitle} actions={actions}>
				{reason ? <p className="dim hw-reason">{reason}</p> : children}
			</Card>
		</div>
	);
}

/** One chip per section that scrolls the long Hardware page to it. */
export function JumpChips() {
	return (
		<nav className="hw-jump" aria-label="Jump to a section">
			{HW_SECTIONS.map((s) => (
				<button
					key={s.id}
					type="button"
					className="chip"
					// the ids are global: look only inside this page (a window and the phone app can both have one)
					onClick={(event) =>
						event.currentTarget
							.closest(".hw")
							?.querySelector(`#${s.id}`)
							?.scrollIntoView({ behavior: "smooth", block: "start" })
					}
				>
					{s.label}
				</button>
			))}
		</nav>
	);
}

export function Stat({
	k,
	v,
	sub,
	hot,
}: {
	k: string;
	v: string;
	sub?: string;
	hot?: boolean;
}) {
	return (
		<div className="hw-stat">
			<span>{k}</span>
			<b className={hot ? "is-hot" : undefined}>{v}</b>
			{sub ? <em>{sub}</em> : null}
		</div>
	);
}

export function Stats({ children }: { children: ReactNode }) {
	return <div className="hw-stats">{children}</div>;
}

/** A chart with its title above it, as on the Overview. */
export function ChartBox({
	title,
	children,
}: {
	title: string;
	children: ReactNode;
}) {
	return (
		<div className="act-chart hw-chart">
			<h2>{title}</h2>
			{children}
		</div>
	);
}

export function Charts({ children }: { children: ReactNode }) {
	return <div className="act-charts">{children}</div>;
}

/** The first-reading wait: the rates need two readings, so the first few seconds have none. */
export function Waiting({ what }: { what: string }) {
	return <p className="dim hw-reason">Waiting for the first {what} reading.</p>;
}
