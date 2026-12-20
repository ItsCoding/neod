import { Button } from "@/components/ui/button";
import { kwh, money, price, sinceText, watts } from "./format";
import { HwChart, type HwRange } from "./HwChart";
import {
	ChartBox,
	Charts,
	HwSection,
	type SectionProps,
	Stat,
	Stats,
	sourceReason,
	Waiting,
} from "./parts";
import { integrateKwh } from "./series";
import { useHwData } from "./useHwData";
import { usePrice } from "./usePrice";

const SPAN_MS: Record<HwRange, number> = {
	live: 5 * 60_000,
	"1h": 3_600_000,
	"24h": 24 * 3_600_000,
	"7d": 7 * 24 * 3_600_000,
	"30d": 30 * 24 * 3_600_000,
};

const SPAN: Record<HwRange, string> = {
	live: "the last 5 minutes",
	"1h": "the last hour",
	"24h": "the last 24 hours",
	"7d": "the last 7 days",
	"30d": "the last 30 days",
};

/** The words next to every cost: what the number does and does not cover. */
export const COST_SCOPE = "CPU package only, not the machine at the wall";

/**
 * Power: package and core watts from the RAPL counters, the energy of the selected range (the watts series integrated over
 * time) and, when the owner set a price, what that energy costs. Without the root helper's counters there is a sentence and no number.
 */
export function PowerSection({
	live,
	recent,
	facts,
	range,
	timeZone,
}: SectionProps) {
	const data = useHwData(["power.package.w", "power.core.w"], range, recent);
	const priceQuery = usePrice();
	const reason = sourceReason(facts, "power");
	const packagePoints = data.points("power.package.w");
	const energy = integrateKwh(packagePoints);
	// the energy counts the history that exists: when it starts later than the range does, say when
	const first = packagePoints[0];
	const last = packagePoints[packagePoints.length - 1];
	const since =
		energy !== null &&
		first &&
		last &&
		last.at - first.at < SPAN_MS[range] * 0.9
			? `since ${sinceText(first.at, range, timeZone)}`
			: undefined;
	const stored = priceQuery.data ?? null;
	return (
		<HwSection
			id="hw-power"
			title="Power"
			subtitle="What the processor draws, from its energy counters"
			reason={reason}
		>
			{live === null ? (
				<Waiting what="power" />
			) : (
				<>
					<Stats>
						<Stat k="Package" v={watts(live.power.packageW)} />
						<Stat
							k="Core domain"
							v={watts(live.power.coreW)}
							sub="RAPL core domain: one core or all, depending on the CPU"
						/>
						<Stat
							k={`Energy, ${SPAN[range]}`}
							v={energy === null ? "-" : kwh(energy)}
							sub={energy === null ? "needs two readings" : since}
						/>
					</Stats>
					{stored && energy !== null ? (
						<p className="hw-cost">
							<b>Cost {money(energy * stored.perKwh, stored.currency)}</b>{" "}
							<span className="dim">
								at {price(stored.perKwh)} {stored.currency} per kWh.{" "}
							</span>
							<em>{COST_SCOPE}</em>
						</p>
					) : null}
					{stored === null && priceQuery.isSuccess ? (
						<p className="dim hw-hint">
							Set a price per kWh in{" "}
							<Button
								variant="link"
								onClick={(event) =>
									event.currentTarget
										.closest(".hw")
										?.querySelector("#hw-settings")
										?.scrollIntoView({ behavior: "smooth", block: "start" })
								}
							>
								Hardware settings
							</Button>{" "}
							to see a cost estimate here.
						</p>
					) : null}
					<Charts>
						<ChartBox title="Power draw">
							<HwChart
								range={range}
								timeZone={timeZone}
								title="Power draw"
								lines={[
									{ label: "Package", points: packagePoints },
									{
										label: "Core domain",
										points: data.points("power.core.w"),
									},
								]}
								unit="W"
								dec={1}
								floor={5}
							/>
						</ChartBox>
					</Charts>
				</>
			)}
		</HwSection>
	);
}
