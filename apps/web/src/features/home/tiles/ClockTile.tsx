import type { TileSize } from "@neo/shared";
import { useEffect, useState } from "react";
import { formatDate, formatTime } from "@/lib/format";
import { useHostInfo } from "@/lib/host";
import { TileHead } from "./parts";
import type { TileDef } from "./registry";

/** "3 days 4 h", "5 h 12 min", "7 min": how long the host has been up. */
export function uptimeText(seconds: number): string {
	const minutes = Math.floor(seconds / 60);
	const days = Math.floor(minutes / 1440);
	const hours = Math.floor((minutes % 1440) / 60);
	if (days > 0) return `${days} ${days === 1 ? "day" : "days"} ${hours} h`;
	if (hours > 0) return `${hours} h ${minutes % 60} min`;
	return `${Math.max(1, minutes)} min`;
}

function ClockBody({ size }: { size: TileSize }) {
	const host = useHostInfo();
	const [now, setNow] = useState(() => Date.now());
	const [read] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 10_000);
		return () => clearInterval(timer);
	}, []);
	const zone = host.data?.timeZone;
	// the host told its uptime when this tile was drawn: it grows by the time since
	const up =
		host.data === undefined
			? null
			: host.data.uptimeSeconds +
				Math.max(0, (now - (host.dataUpdatedAt || read)) / 1000);
	return (
		<div className="hm-body">
			<TileHead icon="clock" title="Clock and uptime" aside={zone} />
			<div className="hm-big">
				<b>{formatTime(now, zone)}</b>
			</div>
			<div className="hm-ms">{formatDate(now, zone)}</div>
			{up !== null ? (
				<div className="hm-ms">
					{size === "1x1" ? "Up " : "The host has been up for "}
					{uptimeText(up)}
				</div>
			) : null}
		</div>
	);
}

export const clockTile: TileDef = {
	kind: "clock",
	title: "Clock and uptime",
	blurb: "The time and date at the host, and how long it has been up.",
	icon: "clock",
	sizes: ["1x1", "2x1"],
	defaultSize: "1x1",
	component: ({ size }) => <ClockBody size={size} />,
	open: () => null,
};
