import {
	ACCESS_PRESETS,
	applyPreset,
	lockedOutMessage,
	NETWORK_LABELS,
	NETWORKS,
	type Network,
	type Policy,
	PRESET_IDS,
	presetOf,
	summarize,
} from "@neo/shared";
import { clsx } from "clsx";
import { Badge } from "@/components/ui/badge";
import { SectionHead } from "@/components/ui/page-header";

/**
 * The starting points of the page. Picking one only fills the form, like any other edit: Save stores it. A card that could
 * not be saved from here is off and says why.
 */
export function Presets({
	policy,
	network,
	editable,
	onPick,
}: {
	/** The policy as the form has it. */
	policy: Policy;
	network: Network;
	/** False while the page is read only; its banner says why. */
	editable: boolean;
	onPick: (next: Policy) => void;
}) {
	const chosen = presetOf(policy);
	const ranges = policy.extraLan.filter((range) => range.trim() !== "").length;
	return (
		<section className="set-lg" aria-label="Presets">
			<SectionHead
				title="Who can reach neod, and from where"
				desc="Pick a starting point: the levels of all apps, and the sign-in from Tailscale and the Internet. Fine-tune below."
			/>
			<div className="acc-presets">
				{PRESET_IDS.map((id) => {
					const preset = ACCESS_PRESETS[id];
					const next = applyPreset(policy, id);
					const why =
						editable && preset.levels.settings[network] !== "full"
							? lockedOutMessage(network)
							: null;
					return (
						<div
							key={id}
							className={clsx(
								"acc-preset",
								chosen === id && "is-on",
								why !== null && "is-off",
							)}
						>
							<div className="acc-preset-h">
								<h3>
									<button
										type="button"
										aria-pressed={chosen === id}
										disabled={!editable || why !== null}
										onClick={() => onPick(next)}
									>
										{preset.label}
									</button>
								</h3>
								{id === "home-tailscale" ? <Badge>Recommended</Badge> : null}
							</div>
							<p>{preset.tagline}</p>
							<dl>
								{NETWORKS.map((net) => (
									<div key={net}>
										<dt>{NETWORK_LABELS[net]}</dt>
										<dd>{summarize(next, net)}</dd>
									</div>
								))}
							</dl>
							{why !== null ? <p className="acc-preset-why">{why}</p> : null}
						</div>
					);
				})}
			</div>
			<p className="acc-preset-foot">
				No card changes the sign-in rule of your home network or the extra
				ranges.
				{ranges === 1
					? " 1 extra range also counts as your home network."
					: ranges > 1
						? ` ${ranges} extra ranges also count as your home network.`
						: ""}
			</p>
			{chosen === "custom" ? (
				<p className="acc-preset-foot">
					<b>Custom</b>: the choices below are your own.
				</p>
			) : null}
		</section>
	);
}
