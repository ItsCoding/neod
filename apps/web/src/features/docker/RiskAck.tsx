import type { RiskCode } from "@neo/shared";
import { Banner } from "@/components/ui/banner";
import { Checkbox } from "@/components/ui/fields";
import { needsAcknowledgement, RISK_TEXT } from "@/features/docker/risk";

/** The risks of a compose file as checkboxes: Deploy stays disabled until each one that needs it is ticked. */
export function RiskAck({
	risks,
	details = [],
	acknowledged,
	onChange,
	title = "This stack asks for powers beyond a normal container",
}: {
	risks: RiskCode[];
	/** The flags as `code|service|detail`: which path, stack or capability each tick is about. */
	details?: string[];
	acknowledged: RiskCode[];
	onChange: (next: RiskCode[]) => void;
	title?: string;
}) {
	const must = risks.filter(needsAcknowledgement);
	const info = risks.filter((r) => !needsAcknowledgement(r));
	if (risks.length === 0) return null;
	return (
		<div className="stack-8">
			{must.length ? (
				<Banner kind="warn" title={title}>
					Tick each one to confirm you want it. neod asks again if a later
					revision adds a new one.
				</Banner>
			) : null}
			{must.map((risk) => (
				<Checkbox
					key={risk}
					name={`ack-${risk}`}
					label={RISK_TEXT[risk].title}
					desc={RISK_TEXT[risk].detail}
					checked={acknowledged.includes(risk)}
					onChange={(e) =>
						onChange(
							e.target.checked
								? [...acknowledged, risk]
								: acknowledged.filter((r) => r !== risk),
						)
					}
				/>
			))}
			{details.length > 0 ? (
				<ul className="help" style={{ margin: 0 }}>
					{details
						.filter((d) => needsAcknowledgement(d.split("|")[0] as RiskCode))
						.map((d) => {
							const [, service = "", ...rest] = d.split("|");
							return (
								<li key={d}>
									{service === "(project)" || service === ""
										? ""
										: `${service}: `}
									{rest.join("|")}
								</li>
							);
						})}
				</ul>
			) : null}
			{info.map((risk) => (
				<p key={risk} className="help">
					{RISK_TEXT[risk].title}: {RISK_TEXT[risk].detail}
				</p>
			))}
		</div>
	);
}

/** Whether every risk that needs a tick has one. */
export const allAcknowledged = (risks: RiskCode[], acknowledged: RiskCode[]) =>
	risks.filter(needsAcknowledgement).every((r) => acknowledged.includes(r));
