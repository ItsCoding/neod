import {
	APP_IDS,
	APP_LABELS,
	type AppId,
	NETWORK_LABELS,
	NETWORKS,
	type Network,
	type Policy,
	summarize,
} from "@neo/shared";
import { SectionHead } from "@/components/ui/page-header";
import { LEVEL_LABELS } from "./changes";

type Mark = "full" | "view" | "hidden" | "off";

const MARK_LABELS: Record<Mark, string> = {
	...LEVEL_LABELS,
	off: "Sign-in is off",
};

/** The marks are what a browser gets, so sign-in off wins over the level. */
const markOf = (policy: Policy, app: AppId, network: Network): Mark =>
	network !== "lan" && !policy.signin[network].allowed
		? "off"
		: policy.levels[app][network];

/** What each network gets with the form as it is: a sentence each, and a mark for every app. */
export function AtAGlance({
	policy,
	passkeyWorks,
}: {
	policy: Policy;
	passkeyWorks: boolean;
}) {
	const someOff = NETWORKS.some(
		(net) => net !== "lan" && !policy.signin[net].allowed,
	);
	return (
		<section className="set-lg">
			<SectionHead
				title="At a glance"
				desc="What each network gets with the choices on this page."
			/>
			<dl className="acc-sent">
				{NETWORKS.map((net) => (
					<div key={net}>
						<dt>{NETWORK_LABELS[net]}</dt>
						<dd>{summarize(policy, net, { passkeyWorks })}</dd>
					</div>
				))}
			</dl>
			{someOff ? (
				<p className="acc-preset-foot">
					Public links and published apps are not changed by this.
				</p>
			) : null}
			<table className="acc-glance" aria-label="At a glance">
				<thead>
					<tr>
						<th scope="col">App</th>
						{NETWORKS.map((net) => (
							<th key={net} scope="col">
								{NETWORK_LABELS[net]}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{APP_IDS.map((app) => (
						<tr key={app}>
							<th scope="row">{APP_LABELS[app]}</th>
							{NETWORKS.map((net) => {
								const mark = markOf(policy, app, net);
								return (
									<td key={net}>
										<span className={`acc-lv is-${mark}`} aria-hidden="true" />
										<span className="sr-only">{MARK_LABELS[mark]}</span>
									</td>
								);
							})}
						</tr>
					))}
				</tbody>
			</table>
			<ul className="acc-key">
				{(["full", "view", "hidden", "off"] as const).map((mark) => (
					<li key={mark}>
						<span className={`acc-lv is-${mark}`} aria-hidden="true" />
						{MARK_LABELS[mark]}
					</li>
				))}
			</ul>
		</section>
	);
}
