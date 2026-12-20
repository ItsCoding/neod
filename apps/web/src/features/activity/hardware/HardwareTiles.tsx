import { celsius, watts } from "./format";
import { useHardwareLive } from "./useHardware";

/** The Overview's two small tiles: CPU temperature and package power. A tile is left out when its value is not there. */
export function HardwareTiles() {
	const { latest } = useHardwareLive();
	if (!latest) return null;
	const tctl = latest.temps.find((t) => t.name === "Tctl");
	const power = latest.power.packageW;
	return (
		<>
			{tctl ? (
				<div className="act-tile card">
					<span>CPU temperature</span>
					<b>{celsius(tctl.celsius)}</b>
					<em>package (Tctl)</em>
				</div>
			) : null}
			{power !== null ? (
				<div className="act-tile card">
					<span>CPU power</span>
					<b>{watts(power)}</b>
					<em>package</em>
				</div>
			) : null}
		</>
	);
}
