import type {
	FlowQueryResult,
	FlowRow,
	FlowScope,
	NameSource,
} from "@neo/shared";
import {
	angleBetween,
	arcLift,
	arcPoints,
	arcWidth,
	HOME,
	toVec,
	type Vec3,
} from "./globe-math";

// What the globe draws, built from a query result: one marker per destination and one arc per destination and direction.
// Destinations the server could place sit on the sphere; the others (no database, or on this network: LAN devices, tailnet peers,
// the tunnel) orbit Home.

export type Marker = {
	id: string;
	label: string;
	nameSource: NameSource;
	ip: string;
	port: number;
	country: string | null;
	asOrg: string | null;
	scope: FlowScope;
	owners: string[];
	bytesIn: number;
	bytesOut: number;
	isNew: boolean;
	/** Connections to it in the range (the rows the table shows). */
	connections: number;
	/** The weight that sizes the marker: bytes, or connections when the kernel does not count bytes. */
	w: number;
	/** Null for a destination that orbits Home. */
	vec: Vec3 | null;
	orbit: number;
	orbitN: number;
	dirs: { out?: true; in?: true };
	/** Traffic in the last minute (a pulse runs along its arcs). */
	live: boolean;
	// the screen position, set when the globe is laid out
	x: number;
	y: number;
	v: boolean;
};

export type ArcModel = {
	key: string;
	markerId: string;
	dir: "out" | "in";
	bytes: number;
	live: boolean;
	/** The line width in pixels. */
	lw: number;
	/** The arc on the sphere; null for an orbiting destination (a short line to Home). */
	pts: Vec3[] | null;
	/** Where the pulse starts, and how fast it runs. */
	phase: number;
	speed: number;
	// the screen polyline, set when the globe is laid out
	sp: { x: number; y: number; v: boolean }[];
};

export type GlobeModel = {
	markers: Marker[];
	arcs: ArcModel[];
	/** The label of each owner key, from the rows and the diagram. */
	ownerLabels: Map<string, string>;
};

export const EMPTY_MODEL: GlobeModel = {
	markers: [],
	arcs: [],
	ownerLabels: new Map(),
};

const HOME_VEC = toVec(HOME.lat, HOME.lon);

/** Rows of this network (LAN, tailnet, tunnel and the like): they have no place on the earth. */
const isLocal = (r: FlowRow) => r.scope !== "internet";

function localKey(r: FlowRow): string {
	return `${r.scope}:${r.peerIp || r.peerName}`;
}

export function buildGlobeModel(
	result: FlowQueryResult,
	opts: {
		bytesOff: boolean;
		/** The addresses with traffic in the last minute. */
		liveIps: ReadonlySet<string>;
		/** Every destination counts as live (the Live range). */
		allLive: boolean;
	},
): GlobeModel {
	const ownerLabels = new Map<string, string>();
	for (const n of result.diagram.nodes)
		if (n.owner) ownerLabels.set(n.owner, n.label);
	for (const r of result.rows) ownerLabels.set(r.owner, r.ownerLabel);

	const connections = new Map<string, number>();
	for (const r of result.rows) {
		const key = isLocal(r) ? localKey(r) : r.peerIp;
		connections.set(key, (connections.get(key) ?? 0) + r.connections);
	}
	const weight = (id: string, bytes: number) =>
		opts.bytesOff ? (connections.get(id) ?? 0) * 0.01 : bytes;

	const markers: Marker[] = [];
	const byId = new Map<string, Marker>();
	const add = (m: Omit<Marker, "x" | "y" | "v" | "orbit" | "orbitN">) => {
		const marker: Marker = { ...m, orbit: -1, orbitN: 0, x: 0, y: 0, v: false };
		markers.push(marker);
		byId.set(marker.id, marker);
	};

	for (const p of result.globe.points) {
		add({
			id: p.id,
			label: p.label,
			nameSource: p.nameSource,
			ip: p.ip,
			port: p.port,
			country: p.country,
			asOrg: p.asOrg,
			scope: p.scope,
			owners: p.owners,
			bytesIn: p.bytesIn,
			bytesOut: p.bytesOut,
			isNew: p.isNew,
			connections: connections.get(p.ip) ?? 0,
			w: weight(p.ip, p.bytesIn + p.bytesOut),
			vec: p.lat !== null && p.lon !== null ? toVec(p.lat, p.lon) : null,
			dirs: {},
			live: opts.allLive || opts.liveIps.has(p.ip),
		});
	}

	// the destinations on this network: one marker per address (or per tunnel hostname)
	const localArcs = new Map<
		string,
		{ markerId: string; dir: "out" | "in"; bytes: number }
	>();
	for (const r of result.rows.filter(isLocal)) {
		const id = `local:${localKey(r)}`;
		const total = r.bytesIn + r.bytesOut;
		const have = byId.get(id);
		if (have) {
			have.bytesIn += r.bytesIn;
			have.bytesOut += r.bytesOut;
			have.w = weight(localKey(r), have.bytesIn + have.bytesOut);
			if (!have.owners.includes(r.owner)) have.owners.push(r.owner);
			have.isNew ||= r.isNew;
			have.live ||= opts.allLive || opts.liveIps.has(r.peerIp);
		} else {
			add({
				id,
				label: r.peerName || r.peerIp,
				nameSource: r.nameSource,
				ip: r.peerIp,
				port: r.port,
				country: null,
				asOrg: null,
				scope: r.scope,
				owners: [r.owner],
				bytesIn: r.bytesIn,
				bytesOut: r.bytesOut,
				isNew: r.isNew,
				connections: connections.get(localKey(r)) ?? 0,
				w: weight(localKey(r), total),
				vec: null,
				dirs: {},
				live: opts.allLive || opts.liveIps.has(r.peerIp),
			});
		}
		const arcKey = `${id}|${r.direction}`;
		const arc = localArcs.get(arcKey);
		if (arc) arc.bytes += total;
		else
			localArcs.set(arcKey, { markerId: id, dir: r.direction, bytes: total });
	}

	// those without a place take turns on the ring around Home
	const orbiting = markers.filter((m) => m.vec === null);
	orbiting.forEach((m, i) => {
		m.orbit = i;
		m.orbitN = orbiting.length;
	});

	const arcs: ArcModel[] = [];
	const addArc = (markerId: string, dir: "out" | "in", bytes: number) => {
		const m = byId.get(markerId);
		if (!m) return;
		m.dirs[dir] = true;
		const i = arcs.length;
		let pts: Vec3[] | null = null;
		if (m.vec) {
			const omega = angleBetween(HOME_VEC, m.vec);
			pts = arcPoints(HOME_VEC, m.vec, 56, arcLift(omega, dir === "in"));
		}
		arcs.push({
			key: `${markerId}|${dir}`,
			markerId,
			dir,
			bytes,
			live: m.live,
			lw: arcWidth(opts.bytesOff ? m.w : bytes, opts.bytesOff),
			pts,
			phase: (i * 0.37) % 1,
			speed: 0.7 + ((i * 53) % 10) / 20,
			sp: [],
		});
	};
	for (const a of result.globe.arcs) addArc(a.point, a.direction, a.bytes);
	for (const a of localArcs.values()) addArc(a.markerId, a.dir, a.bytes);

	return { markers, arcs, ownerLabels };
}

/** The destination to show for a "Show only this destination" search: its address, else its name. */
export function searchKeyOf(m: Marker): string {
	return m.ip || m.label;
}

/** The id of the marker a table row or a ticker line belongs to: the address, or `local:` and the scope and address on this network. */
export function markerIdOf(r: {
	scope: FlowScope;
	peerIp: string;
	peerName: string;
}): string {
	return r.scope === "internet"
		? r.peerIp
		: `local:${r.scope}:${r.peerIp || r.peerName}`;
}
