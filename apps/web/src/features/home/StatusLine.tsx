import type { AttentionItem } from "@neo/shared";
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
import { AttentionPills } from "./AttentionCard";
import { AttentionList } from "./AttentionList";
import { BoxesLine, Computers } from "./BoxesLine";
import { RANGE_NAME, type Range } from "./series";
import type { Connection } from "./useHostMetrics";

export const RANGES: Range[] = ["1h", "6h", "24h", "7d"];

/**
 * The fixed top of the Overview (not a tile): the state in a word, the host, its uptime, the LAN address, the range switch of the
 * load tiles and the attention list.
 */
export function StatusLine({
	conn,
	refused,
	address,
	attention,
	checking,
	failed,
	range,
	onRange,
	showRange,
	onEdit,
}: {
	conn: Connection;
	/** `refused` only: the sentence of the refused call. */
	refused?: string | undefined;
	address: string;
	attention: AttentionItem[];
	/** The attention list has not been read yet: the host is neither healthy nor ailing as far as the page knows. */
	checking: boolean;
	/** The attention list could not be read: the same, and the page says so. */
	failed: boolean;
	range: Range;
	onRange: (range: Range) => void;
	/** The range switch is for the load tiles: hidden while connecting or when none is on the grid. */
	showRange: boolean;
	/** An Edit button in the status line, for a page that has no title bar of its own (the classic layout). */
	onEdit?: () => void;
}) {
	// The sign-in over the desktop (the session ended) is the reason the feeds are silent: say that, not "Connection lost".
	const cover = useCover() === "signed-out";
	const host = useHostInfo().data;
	const needs = conn === "live" && attention.length > 0;
	const unknown = checking || failed;
	const title = cover
		? "Signed out"
		: needs
			? "Needs attention"
			: conn === "live"
				? failed
					? "Could not check what needs attention"
					: checking
						? "Checking…"
						: "All systems operational"
				: conn === "connecting"
					? "Connecting to the host"
					: conn === "refused"
						? refused
						: "Connection lost";
	const bad = needs && attention.some((i) => i.level === "error");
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
						(conn === "reconnecting" || (needs && !bad)) && "is-warn",
						bad && "is-bad",
						((conn === "live" && unknown && !needs) || conn === "refused") &&
							"is-neutral",
					)}
				/>
				<div className="hm-b1">
					<h1>{title}</h1>
					{conn === "reconnecting" && !cover ? (
						<Status kind="warn">Reconnecting</Status>
					) : null}
					{conn === "reconnecting" && !cover && reconnectHint() ? (
						<small>{reconnectHint()}</small>
					) : null}
					{needs && !cover ? <AttentionPills items={attention} /> : null}
					{host ? (
						<span className="hm-host">
							{panelName(host)}
							{uptime ? ` · up ${uptime}` : ""}
						</span>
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
					{onEdit ? (
						<Button size="sm" icon="sliders" onClick={onEdit}>
							Edit
						</Button>
					) : null}
				</div>
			</div>
			{cover ? null : <BoxesLine />}
			{cover ? null : <AttentionList items={attention} />}
			{cover ? null : <Computers />}
		</section>
	);
}
