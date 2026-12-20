import { Button } from "@/components/ui/button";
import { countryName, fmtBytes, fmtCount, SOURCE_LABEL } from "./format";
import { HOME } from "./globe-math";
import type { Marker } from "./globe-model";

/** The chip beside a name: where the name came from, or the scope of an address on this network. */
export function SourceChip({
	marker,
}: {
	marker: Pick<Marker, "nameSource" | "scope">;
}) {
	if (marker.scope === "tailscale")
		return <span className="nf-src scope ts">Tailscale</span>;
	if (marker.scope === "tunnel")
		return (
			<span
				className="nf-src scope tun"
				title="Arrived via the Cloudflare tunnel"
			>
				tunnel
			</span>
		);
	if (marker.nameSource === "ip") return <span className="nf-src ip">IP</span>;
	return (
		<>
			<span className="nf-src">{SOURCE_LABEL[marker.nameSource]}</span>
			{marker.scope === "lan" ? (
				<span className="nf-src scope">LAN</span>
			) : null}
		</>
	);
}

/** Where a destination is, in words. */
export function whereOf(m: Marker): string {
	if (m.scope === "lan") return "This network";
	if (m.scope === "tunnel") return "Visitor IPs are not recorded";
	if (m.scope === "tailscale") return "Your tailnet";
	if (!m.country) return "Unknown location";
	return countryName(m.country);
}

/** The label card of the globe: hostname, where the name came from, IP and port, owners, bytes and place. */
export function GlobeCard({
	marker,
	dir,
	arcBytes,
	pinned,
	home,
	ownerLabels,
	bytesOff,
	connections,
	onShowOnly,
	onClose,
}: {
	marker: Marker | null;
	/** Hovering an arc: just that direction. */
	dir: "out" | "in" | null;
	arcBytes: number | null;
	pinned: boolean;
	home: boolean;
	ownerLabels: Map<string, string>;
	bytesOff: boolean;
	connections?: number;
	onShowOnly: (m: Marker) => void;
	onClose: () => void;
}) {
	if (home)
		return (
			<>
				<div className="h">
					<b>{HOME.name}</b>
				</div>
				<div className="sub">Home · where neod runs</div>
			</>
		);
	if (!marker) return null;
	const dirs = dir ? { [dir]: true } : marker.dirs;
	return (
		<>
			<div className="h">
				<b>{marker.label}</b>
				<SourceChip marker={marker} />
				{marker.isNew ? <span className="nf-new-b">New</span> : null}
			</div>
			<div className="sub">
				{dirs.out ? <span className="o">Out</span> : null}
				{dirs.out && dirs.in ? " + " : null}
				{dirs.in ? <span className="n">In</span> : null}
				{marker.asOrg ? ` · ${marker.asOrg}` : ""}
			</div>
			<dl>
				<dt>IP · port</dt>
				<dd>
					{marker.ip || "—"} · {marker.port}
				</dd>
				<dt>Owner</dt>
				<dd className="owners">
					{marker.owners.map((o) => (
						<span key={o}>
							{ownerLabels.get(o) ?? o.slice(o.indexOf(":") + 1)}
						</span>
					))}
				</dd>
				<dt>Bytes</dt>
				<dd>
					{bytesOff ? (
						"counting is off"
					) : dir && arcBytes !== null ? (
						<>
							<span className="nf-arr">{dir === "in" ? "↓" : "↑"}</span>
							{fmtBytes(arcBytes)}
						</>
					) : (
						<>
							<span className="nf-arr">↓</span>
							{fmtBytes(marker.bytesIn)} · <span className="nf-arr">↑</span>
							{fmtBytes(marker.bytesOut)}
						</>
					)}
					{connections !== undefined ? ` · ${fmtCount(connections)} conn` : ""}
				</dd>
				<dt>Where</dt>
				<dd>
					{whereOf(marker)}
					{marker.country && marker.scope === "internet" ? (
						<span className="dim"> · {marker.country}</span>
					) : null}
				</dd>
			</dl>
			{pinned ? (
				<div className="foot">
					<Button size="sm" onClick={() => onShowOnly(marker)}>
						Show only this destination
					</Button>
					<Button size="sm" variant="ghost" onClick={onClose}>
						Close
					</Button>
				</div>
			) : null}
		</>
	);
}
