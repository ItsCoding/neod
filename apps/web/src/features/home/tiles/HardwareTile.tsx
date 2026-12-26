import type { TileSize } from "@neo/shared";
import { celsius, watts } from "@/features/activity/hardware/format";
import { useHardwareLive } from "@/features/activity/hardware/useHardware";
import { useFeatures } from "@/lib/features";
import { useTileActive } from "./home-data";
import { TileHead, TileLoading, TileNote } from "./parts";
import type { TileDef } from "./registry";

const TEMPS = { "1x1": 1, "2x1": 3, "2x2": 8 } as const;

function HardwareBody({ size }: { size: TileSize }) {
	const on = useFeatures()?.includes("activity") === true;
	const active = useTileActive();
	const { latest, conn } = useHardwareLive(on && active);
	if (!latest)
		return conn === "reconnecting" ? (
			<TileNote
				icon="gauge"
				title="Hardware"
				text="The hardware readings do not answer."
				href="/activity/hardware?box=local"
				linkLabel="Open Hardware"
			/>
		) : (
			<TileLoading icon="gauge" title="Hardware" />
		);
	// the processor package first (Tctl on AMD, Package id 0 on Intel), then the others, hottest first
	const temps = [...latest.temps].sort(
		(a, b) =>
			Number(/tctl|package/i.test(b.name)) -
				Number(/tctl|package/i.test(a.name)) || b.celsius - a.celsius,
	);
	const shown = temps.slice(0, TEMPS[size as keyof typeof TEMPS] ?? 3);
	const power = latest.power.packageW;
	const first = shown[0];
	if (!first && power === null)
		return (
			<div className="hm-body">
				<TileHead icon="gauge" title="Hardware" />
				<p className="hm-empty">This host reports no temperatures or power.</p>
			</div>
		);
	return (
		<div className="hm-body">
			<TileHead
				icon="gauge"
				title="Hardware"
				aside={power !== null ? watts(power) : undefined}
			/>
			{size === "1x1" ? (
				<div className="hm-big">
					<b>{first ? celsius(first.celsius) : watts(power)}</b>
					<small>{first ? first.name : "package power"}</small>
				</div>
			) : (
				<ul className="hm-top" aria-label="Temperatures">
					{shown.map((t) => (
						<li key={t.name}>
							<span>{t.name}</span>
							<b>{celsius(t.celsius)}</b>
						</li>
					))}
					{power !== null ? (
						<li>
							<span>Package power</span>
							<b>{watts(power)}</b>
						</li>
					) : null}
				</ul>
			)}
		</div>
	);
}

export const hardwareTile: TileDef = {
	kind: "hardware",
	title: "Hardware",
	blurb: "Temperatures and the power the processor draws.",
	icon: "gauge",
	sizes: ["1x1", "2x1", "2x2"],
	defaultSize: "1x1",
	feature: "activity",
	featureOff: "Needs the Activity app, which is off on this host.",
	component: ({ size }) => <HardwareBody size={size} />,
	open: () => "/activity/hardware?box=local",
};
