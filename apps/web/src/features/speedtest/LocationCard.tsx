import type { SpeedtestRun } from "@neo/shared";
import { Card } from "@/components/ui/card";
import { asnText, distanceKm } from "./format";

const W = 300;
const H = 120;
const PAD = 0.15;

type Pt = { lat: number; lon: number };

/**
 * The two points on a local equirectangular projection (longitude scaled by the cosine of the mean latitude), fitted into the
 * box with 15 % padding on every side. Two nearly equal points still get a visible span.
 */
export function project(
	a: Pt,
	b: Pt,
): { a: [number, number]; b: [number, number] } {
	const k = Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
	const ax = a.lon * k;
	const bx = b.lon * k;
	const minX = Math.min(ax, bx);
	const minY = Math.min(a.lat, b.lat);
	const spanX = Math.max(Math.abs(ax - bx), 1e-6);
	const spanY = Math.max(Math.abs(a.lat - b.lat), 1e-6);
	const innerW = W * (1 - 2 * PAD);
	const innerH = H * (1 - 2 * PAD);
	// one scale for both axes, so that distances keep their shape; the line is centred in the box
	const scale = Math.min(innerW / spanX, innerH / spanY);
	const offX = (W - spanX * scale) / 2;
	const offY = (H - spanY * scale) / 2;
	const at = (x: number, lat: number): [number, number] => [
		offX + (x - minX) * scale,
		H - (offY + (lat - minY) * scale),
	];
	return { a: at(ax, a.lat), b: at(bx, b.lat) };
}

const place = (city: string | null, country: string | null) =>
	[city, country].filter(Boolean).join(", ") || null;

/** Where the line and the Cloudflare edge are, with the lines Cloudflare reported. No map tiles: two dots and a line. */
export function LocationCard({ run }: { run: SpeedtestRun }) {
	const client =
		run.clientLat !== null && run.clientLon !== null
			? { lat: run.clientLat, lon: run.clientLon }
			: null;
	const edge =
		run.coloLat !== null && run.coloLon !== null
			? { lat: run.coloLat, lon: run.coloLon }
			: null;
	const asn = asnText(run.asn);
	const server = run.coloCity
		? run.colo
			? `${run.coloCity} (${run.colo})`
			: run.coloCity
		: run.colo;
	const lines: string[] = [];
	if (run.ipVersion) lines.push(`Connected via IPv${run.ipVersion}`);
	if (server) lines.push(`Server: ${server}`);
	if (asn) lines.push(`Network: ${asn}`);
	if (run.publicIp) lines.push(`Public IP: ${run.publicIp}`);
	const yourPlace = place(run.city, run.country);
	let map = null;
	if (client && edge) {
		const p = project(client, edge);
		const km = distanceKm(client, edge);
		const anchor = (x: number) => (x > W / 2 ? "end" : "start");
		const dx = (x: number) => (x > W / 2 ? -8 : 8);
		map = (
			<svg
				className="sp-map"
				viewBox={`0 0 ${W} ${H}`}
				role="img"
				aria-label={`Your line and the server are ${km} km apart`}
			>
				<line
					className="sp-map-line"
					x1={p.a[0]}
					y1={p.a[1]}
					x2={p.b[0]}
					y2={p.b[1]}
				/>
				<circle className="sp-map-you" cx={p.a[0]} cy={p.a[1]} r="4" />
				<circle className="sp-map-edge" cx={p.b[0]} cy={p.b[1]} r="4" />
				<text
					className="sp-map-label"
					x={p.a[0] + dx(p.a[0])}
					y={p.a[1] + (p.a[1] > p.b[1] ? 14 : -8)}
					textAnchor={anchor(p.a[0])}
				>
					{yourPlace ?? "Your line"}
				</text>
				<text
					className="sp-map-label"
					x={p.b[0] + dx(p.b[0])}
					y={p.b[1] + (p.b[1] > p.a[1] ? 14 : -8)}
					textAnchor={anchor(p.b[0])}
				>
					{run.coloCity ?? run.colo ?? "Server"}
				</text>
				<text className="sp-map-km" x={W / 2} y={H - 4} textAnchor="middle">
					{km} km
				</text>
			</svg>
		);
	}
	return (
		<Card title="Server location">
			<div className="sp-loc">
				{map}
				{lines.length > 0 ? (
					<ul className="sp-loc-lines">
						{lines.map((l) => (
							<li key={l}>{l}</li>
						))}
					</ul>
				) : (
					<p className="muted t13">
						Cloudflare did not say where the server is.
					</p>
				)}
			</div>
		</Card>
	);
}
