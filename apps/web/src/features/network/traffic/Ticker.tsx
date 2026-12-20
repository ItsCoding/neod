import type { FlowTickerItem } from "@neo/shared";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { Filters } from "./filters";
import { fmtClock } from "./format";
import { markerIdOf } from "./globe-model";

/** Whether a connection event passes the filters of the page (owner, direction, scope, search). */
export function tickerMatches(item: FlowTickerItem, f: Filters): boolean {
	if (f.owners.length > 0 && !f.owners.includes(item.owner)) return false;
	if (f.dir !== "both" && f.dir !== item.direction) return false;
	if (f.scopes.length < 4 && !f.scopes.includes(item.scope)) return false;
	const q = f.q.trim().toLowerCase();
	if (q === "") return true;
	return [
		item.peerName,
		item.peerIp,
		item.ownerLabel,
		String(item.port),
		item.proto,
	]
		.join(" ")
		.toLowerCase()
		.includes(q);
}

const stable = (t: FlowTickerItem) =>
	`${t.ts}|${t.event}|${t.owner}|${t.peerIp}|${t.port}`;

/** A key for each line; two identical events in the same millisecond get a counter. */
function keysOf(items: readonly FlowTickerItem[]): string[] {
	const count = new Map<string, number>();
	return items.map((t) => {
		const base = stable(t);
		const n = count.get(base) ?? 0;
		count.set(base, n + 1);
		return n === 0 ? base : `${base}|${n}`;
	});
}

/**
 * The recent connections: what opened and closed, newest first, following the filters. Pause freezes the list so a line can be
 * read; the data keeps arriving and shows when it is resumed.
 */
export function Ticker({
	items,
	filters,
	conn,
	highlightId,
	onHighlight,
	onEvent,
}: {
	items: FlowTickerItem[];
	filters: Filters;
	conn: "connecting" | "live" | "reconnecting";
	highlightId: string | null;
	onHighlight: (id: string | null) => void;
	/** A new connection appeared (the globe flares the destination). */
	onEvent?: (item: FlowTickerItem) => void;
}) {
	const [paused, setPaused] = useState(false);
	const frozen = useRef<FlowTickerItem[]>([]);
	const live = items.filter((t) => tickerMatches(t, filters)).slice(0, 24);
	if (!paused) frozen.current = live;
	const shown = paused ? frozen.current : live;
	const keys = keysOf(shown);

	// lines that arrived since the last batch slide in, and flare their dot on the globe
	const before = useRef<Set<string> | null>(null);
	const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
	useEffect(() => {
		const had = before.current;
		before.current = new Set(items.map(stable));
		if (had === null) return;
		const arrived = items.filter((t) => !had.has(stable(t)));
		setFresh(new Set(arrived.map(stable)));
		if (onEvent) for (const t of arrived.slice(0, 3)) onEvent(t);
	}, [items, onEvent]);

	return (
		<aside className="nf-panel nf-ticker" aria-label="Recent connections">
			<div className="nf-panel-h">
				<span className="nf-eyebrow in">Recent connections</span>
				<span className="sub">
					{conn === "reconnecting" ? "Reconnecting" : null}
				</span>
				<Button
					variant="ghost"
					size="sm"
					aria-pressed={paused}
					onClick={() => setPaused((p) => !p)}
				>
					{paused ? "Resume" : "Pause"}
				</Button>
			</div>
			<div className="nf-tick-list" aria-live="off">
				{shown.length === 0 ? (
					<div className="nf-tick-empty">
						{conn === "connecting"
							? "Waiting for connections."
							: "No connections match the filters."}
					</div>
				) : (
					shown.map((t, i) => {
						const id = markerIdOf(t);
						return (
							// biome-ignore lint/a11y/noStaticElementInteractions: hovering a line only lights its dot on the globe
							<div
								key={keys[i]}
								className={`nf-tick-row ${t.direction}${fresh.has(stable(t)) && !paused ? " new-in" : ""}${t.event === "DESTROY" ? " gone" : ""}${id === highlightId ? " is-hl" : ""}`}
								onMouseEnter={() => onHighlight(id)}
								onMouseLeave={() => onHighlight(null)}
							>
								<span className="t">{fmtClock(t.ts)}</span>
								<span className="a">{t.direction === "in" ? "↓" : "↑"}</span>
								<div className="m">
									<div className="hn">
										{t.peerName || t.peerIp}
										{t.port ? `:${t.port}` : ""}
									</div>
									<div className="ow">
										{t.ownerLabel} · {t.proto}
										{t.direction === "in" ? " · in" : ""}
									</div>
								</div>
								<span className="b">
									{t.event === "NEW" ? "opened" : "closed"}
								</span>
							</div>
						);
					})
				)}
			</div>
		</aside>
	);
}
