import { useMemo } from "react";
import { groupPeers, type Peer } from "./editor/peers";

/**
 * The other devices that have the page open right now: one chip per device (label and colour, with a count when it has
 * several tabs in it). The colour is the one of that device's cursor in the text. Nothing is drawn when you are alone.
 */
export function PresenceChips({ peers }: { peers: readonly Peer[] }) {
	const groups = useMemo(() => groupPeers(peers), [peers]);
	if (groups.length === 0) return null;
	return (
		<ul aria-label="Also in this page" className="nt-peers">
			{groups.map((group) => (
				<li
					className="nt-peer"
					key={`${group.name}\n${group.color}`}
					title={
						group.count > 1 ? `${group.name} (${group.count} tabs)` : group.name
					}
				>
					<span
						aria-hidden="true"
						className="nt-peer-dot"
						style={{ backgroundColor: group.color }}
					/>
					<span className="truncate">{group.name}</span>
					{group.count > 1 ? <em>{group.count}</em> : null}
				</li>
			))}
		</ul>
	);
}
