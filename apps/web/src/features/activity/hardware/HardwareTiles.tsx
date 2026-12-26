import { processorTemp } from "@neo/shared";
import { celsius, watts } from "./format";
import { useHardwareLive } from "./useHardware";

/** The Overview's two small tiles: CPU temperature and package power. A tile is left out when its value is not there. */
export function HardwareTiles() {
	const { latest } = useHardwareLive();
	if (!latest) return null;
	const temp = processorTemp(latest.temps);
	const power = latest.power.packageW;
	return (
		<>
			{temp ? (
				<div className="act-tile card">
					<span>CPU temperature</span>
					<b>{celsius(temp.celsius)}</b>
					<em>{temp.name === "Tctl" ? "package (Tctl)" : "package"}</em>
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
