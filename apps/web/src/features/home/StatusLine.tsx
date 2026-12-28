import clsx from "clsx";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { Status } from "@/components/ui/status-dot";
import { formatUptime } from "@/features/machines/format";
import { reconnectHint } from "@/lib/connection";
import { copyText } from "@/lib/hooks";
import { panelName, useHostInfo } from "@/lib/host";
import { useCover } from "@/lib/signed-out";
import { BoxesLine, Computers } from "./BoxesLine";
import { RANGE_NAME, type Range } from "./series";
import type { Connection } from "./useHostMetrics";

export const RANGES: Range[] = ["1h", "6h", "24h", "7d"];

/**
 * The fixed top of the Overview (not a tile): the host's name and uptime (in words when the page is not connected to it), the LAN
 * address, the range switch of the load tiles and the other computers. What needs the owner is a tile under it.
 */
export function StatusLine({
	conn,
	refused,
	address,
	range,
	onRange,
	showRange,
	onEdit,
	counter,
}: {
	conn: Connection;
	/** `refused` only: the sentence of the refused call. */
	refused?: string | undefined;
	address: string;
	range: Range;
	onRange: (range: Range) => void;
	/** The range switch is for the load tiles: hidden while connecting or when none is on the grid. */
	showRange: boolean;
	/** An Edit button in the status line, for a page that has no title bar of its own (the classic layout). */
	onEdit?: () => void;
	/** What needs the owner, counted: for such a page while the tile is off the grid. */
	counter?: { label: string; count: number | "?"; onOpen: () => void };
}) {
	// The sign-in over the desktop (the session ended) is the reason the feeds are silent: say that, not "Connection lost".
	const cover = useCover() === "signed-out";
	const host = useHostInfo().data;
	const name = host ? panelName(host) : null;
	// the name is the heading while all is as it should be; a state that is not takes its place and the name moves behind it
	const state = cover
		? "Signed out"
		: conn === "live"
			? null
			: conn === "connecting"
				? "Connecting to the host"
				: conn === "refused"
					? refused
					: "Connection lost";
	const uptime =
		host?.uptimeSeconds === undefined
			? null
			: formatUptime(Date.now() - host.uptimeSeconds * 1000, Date.now());
	return (
		<section className="card hm-banner" aria-label="System status">
			<div className="hm-s1">
				<span
					className={clsx(
						"hm-sdot",
						conn === "reconnecting" && "is-warn",
						conn === "refused" && "is-neutral",
					)}
				/>
				<div className="hm-b1">
					<h1>{state ?? name ?? "Overview"}</h1>
					{conn === "reconnecting" && !cover ? (
						<Status kind="warn">Reconnecting</Status>
					) : null}
					{conn === "reconnecting" && !cover && reconnectHint() ? (
						<small>{reconnectHint()}</small>
					) : null}
					{state !== null && name !== null ? (
						<span className="hm-host">
							{name}
							{uptime ? ` · up ${uptime}` : ""}
						</span>
					) : uptime ? (
						<span className="hm-host">up {uptime}</span>
					) : null}
				</div>
				<div className="hm-b2">
					<button
						type="button"
						className="copy-chip"
						aria-label="Copy LAN address"
						onClick={() => void copyText(address)}
					>
						<em>LAN</em>
						{address}
						<Icon name="copy" size="sm" />
					</button>
					{showRange ? (
						<div className="hm-range">
							<span className="dim">{RANGE_NAME[range]}</span>
							<Segmented
								label="Time range"
								options={RANGES.map((r) => ({ value: r, label: r }))}
								value={range}
								onValueChange={(next) => onRange(next as Range)}
							/>
						</div>
					) : null}
					{counter ? (
						<Button
							size="sm"
							icon="alert-triangle"
							className="hm-counter"
							aria-label={counter.label}
							title={counter.label}
							onClick={counter.onOpen}
						>
							{counter.count}
						</Button>
					) : null}
					{onEdit ? (
						<Button size="sm" icon="sliders" onClick={onEdit}>
							Edit
						</Button>
					) : null}
				</div>
			</div>
			{cover ? null : <BoxesLine />}
			{cover ? null : <Computers />}
		</section>
	);
}
