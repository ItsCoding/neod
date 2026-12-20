// Who else is in the page: the awareness states of the other connections, reduced to a name and a colour. Awareness comes
// from other devices over the socket, so every value is checked before it is shown or used in a style.
import type { Awareness } from "y-protocols/awareness";

const COLOR = /^(#[\da-f]{3,8}|hsl\([\d. %]+\))$/i;

export const safeColor = (value: unknown) =>
	typeof value === "string" && COLOR.test(value) ? value : "#7c3aed";

export const safeName = (value: unknown) =>
	typeof value === "string" && value.trim() !== ""
		? [...value.trim()].slice(0, 24).join("")
		: "Someone";

/** One connection (a tab) of another device. */
export type Peer = { clientId: number; name: string; color: string };

/** The other connections in the page, in a stable order. Own connection and ones that have not introduced themselves are left out. */
export function peersOf(awareness: Awareness): Peer[] {
	const peers: Peer[] = [];
	for (const [clientId, state] of awareness.getStates()) {
		if (clientId === awareness.clientID) continue;
		const data = (state as { data?: { name?: unknown; color?: unknown } }).data;
		if (!data) continue;
		peers.push({
			clientId,
			name: safeName(data.name),
			color: safeColor(data.color),
		});
	}
	return peers.sort((a, b) => a.clientId - b.clientId);
}

/** Same name and colour are one device with several tabs open: one chip with a count. */
export type PeerGroup = { name: string; color: string; count: number };

export function groupPeers(peers: readonly Peer[]): PeerGroup[] {
	const groups = new Map<string, PeerGroup>();
	for (const peer of peers) {
		const key = `${peer.name}\n${peer.color}`;
		const known = groups.get(key);
		if (known) known.count += 1;
		else groups.set(key, { name: peer.name, color: peer.color, count: 1 });
	}
	return [...groups.values()];
}

/** Calls `listener` with the current peers now and whenever they change; returns the way to stop. */
export function watchPeers(
	awareness: Awareness,
	listener: (peers: Peer[]) => void,
): () => void {
	let last = "";
	const emit = () => {
		const peers = peersOf(awareness);
		const key = JSON.stringify(peers);
		if (key === last) return;
		last = key;
		listener(peers);
	};
	awareness.on("change", emit);
	emit();
	return () => awareness.off("change", emit);
}
