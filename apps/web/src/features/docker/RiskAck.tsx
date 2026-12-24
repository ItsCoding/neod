import {
	isRiskMarker,
	type RiskCode,
	riskValueText,
	splitRiskKey,
} from "@neo/shared";
import { useId } from "react";
import { Banner } from "@/components/ui/banner";
import { Checkbox } from "@/components/ui/fields";
import { needsAcknowledgement, RISK_TEXT } from "@/features/docker/risk";

/** A risk key as a line: the service and the concrete value, or what it means when there is none. */
export const riskLine = (key: string): string => {
	const { code, service, value } = splitRiskKey(key);
	// `(project)` is the server's word for a setting of the whole file, not the name of a service
	const where = service && service !== "(project)" ? service : "stack";
	// a marker is nothing the owner could look for in the file; a code this page does not know stands as it is
	const title = RISK_TEXT[code as RiskCode]?.title ?? code;
	return `${where}: ${isRiskMarker(code, value) ? title : riskValueText(key)}`;
};

/** What the owner allowed this stack before and the file still asks for: named, with nothing to tick. */
export function AllowedList({ keys }: { keys: string[] }) {
	const label = useId();
	if (keys.length === 0) return null;
	return (
		<div>
			<p className="help" id={label}>
				Already allowed for this stack
			</p>
			<ul
				className="help"
				style={{ margin: 0, overflowWrap: "anywhere" }}
				aria-labelledby={label}
			>
				{keys.map((key) => (
					<li key={key}>{riskLine(key)}</li>
				))}
			</ul>
		</div>
	);
}

/** The risks of a compose file as checkboxes: Deploy stays disabled until each one that needs it is ticked. */
export function RiskAck({
	risks,
	details = [],
	allowed = [],
	acknowledged,
	onChange,
	title = "This stack asks for powers beyond a normal container",
	later = false,
	box,
}: {
	risks: RiskCode[];
	/** The flags as `code|service|detail`: which path, stack or capability each tick is about. */
	details?: string[];
	/** The flags that are allowed already: listed without a tick. */
	allowed?: string[];
	acknowledged: RiskCode[];
	onChange: (next: RiskCode[]) => void;
	title?: string;
	/** The ticks are asked for somewhere else (the stack's page): what will be asked is listed, with nothing to tick. */
	later?: boolean;
	/** The other box the stack is on: the confirmation names it. */
	box?: string | undefined;
}) {
	const must = risks.filter(needsAcknowledgement);
	const info = risks.filter((r) => !needsAcknowledgement(r));
	if (risks.length === 0 && allowed.length === 0) return null;
	return (
		<div className="stack-8">
			{must.length ? (
				<Banner kind="warn" title={box ? `${title}, on ${box}` : title}>
					{later
						? "neod creates the stack and asks you to allow these on its page before it starts anything:"
						: "Tick each one to confirm you want it. neod asks again if a later revision adds a new one."}
					{later ? ` ${must.map((r) => RISK_TEXT[r].title).join(", ")}.` : null}
					{box
						? ` Whoever controls this server can get root on ${box} this way.`
						: null}
				</Banner>
			) : null}
			{(later ? [] : must).map((risk) => (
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
				<ul className="help" style={{ margin: 0, overflowWrap: "anywhere" }}>
					{details
						.filter((d) => needsAcknowledgement(d.split("|")[0] as RiskCode))
						.map((d) => (
							<li key={d}>{riskLine(d)}</li>
						))}
				</ul>
			) : null}
			<AllowedList keys={allowed} />
			{info.map((risk) => (
				<p key={risk} className="help">
					{RISK_TEXT[risk].title}:{" "}
					{box && risk === "published_ports"
						? // there is no gateway for an app on another box
							`neod removes host ports (an app on ${box} is reached by its direct port); this is only a note.`
						: RISK_TEXT[risk].detail}
				</p>
			))}
		</div>
	);
}

/** Whether every risk that needs a tick has one. */
export const allAcknowledged = (risks: RiskCode[], acknowledged: RiskCode[]) =>
	risks.filter(needsAcknowledgement).every((r) => acknowledged.includes(r));
