import type { ApprovalDisplay, ApprovalView } from "@neo/server";
import { ShownInline, ShownText } from "./ShownText";

// What a card shows beyond its known fields: the warnings of settings that widen what runs, and every other field of the
// tool's input, verbatim and with hidden characters made visible, so an approval is never given for a field the owner did not see.

/** One bold line per risky setting that is on, above the call itself. */
export function FlagLines({ display }: { display: ApprovalDisplay }) {
	if (!display.flags || display.flags.length === 0) return null;
	return (
		<ul className="cv-flags" aria-label="Risky settings">
			{display.flags.map((line) => (
				<li key={line}>
					<b>
						<ShownInline value={{ text: line, hidden: 0, nonAscii: false }} />
					</b>
				</li>
			))}
		</ul>
	);
}

export function Extras({ display }: { display: ApprovalDisplay }) {
	if (!display.extra) return null;
	return (
		<div className="cv-extras">
			<div className="cv-cap">Other settings Claude asked for</div>
			<ShownText value={display.extra} />
		</div>
	);
}

/** The note of a question or plan that needs more than a tap because of what it carries. */
export function FactorNote({ view }: { view: ApprovalView }) {
	if (view.class !== "critical") return null;
	return (
		<div className="cv-cap cv-needs-factor">Needs your password or passkey</div>
	);
}
