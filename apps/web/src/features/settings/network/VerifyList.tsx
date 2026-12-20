import type { VerifyResult } from "@neo/shared";
import clsx from "clsx";
import { Icon, type IconName } from "@/components/icons";

const ICON: Record<VerifyResult["checks"][number]["state"], IconName> = {
	pass: "check-circle",
	warn: "alert-triangle",
	fail: "x-circle",
	skipped: "circle-dot",
};

/** The checks of one Verify run: state icon, what was checked, what came back and what to do about it. */
export function VerifyList({ result }: { result: VerifyResult }) {
	return (
		<ul className="set-gw-checks" aria-label="Verify results">
			{result.checks.map((check) => (
				<li key={check.id} className={clsx("set-gw-ck", `is-${check.state}`)}>
					<Icon
						name={check.id === "client-notes" ? "info" : ICON[check.state]}
						size="sm"
					/>
					<span>
						<b>{check.label}</b>
						<span className="sr-only"> ({check.state})</span>
						<span className="set-gw-det">{check.detail}</span>
						{check.fix ? (
							<span className="set-gw-fix">
								<em>What to do:</em> {check.fix}
							</span>
						) : null}
					</span>
				</li>
			))}
		</ul>
	);
}
