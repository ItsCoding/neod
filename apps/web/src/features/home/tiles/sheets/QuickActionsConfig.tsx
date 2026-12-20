import {
	MAX_QUICK_ACTIONS,
	type QuickAction,
	QuickActionsTileConfig,
	readTileConfig,
} from "@neo/shared";
import { useState } from "react";
import { Checkbox } from "@/components/ui/fields";
import { useLanTopology } from "@/features/network/queries";
import { useFeatures } from "@/lib/features";
import { OPEN_PAGES, RUN_ACTIONS } from "../quick-actions";
import type { ConfigSheet } from "../registry";
import { ConfigShell } from "./ConfigShell";

const same = (a: QuickAction, b: QuickAction) =>
	a.type === b.type &&
	(a.type === "open" ? a.href === (b as typeof a).href : true) &&
	(a.type === "wake" ? a.mac === (b as typeof a).mac : true);

/** Which actions the Quick actions tile has: up to six, from the fixed list (pages, the three runs, Wake for a device). */
export const QuickActionsConfig: ConfigSheet = ({
	config,
	onSave,
	onClose,
}) => {
	const features = useFeatures();
	const topology = useLanTopology();
	const [chosen, setChosen] = useState<QuickAction[]>(
		() => readTileConfig(QuickActionsTileConfig, config)?.actions ?? [],
	);
	const has = (action: QuickAction) => chosen.some((c) => same(c, action));
	const full = chosen.length >= MAX_QUICK_ACTIONS;
	const toggle = (action: QuickAction, on: boolean) =>
		setChosen((now) =>
			on
				? now.length >= MAX_QUICK_ACTIONS
					? now
					: [...now, action]
				: now.filter((c) => !same(c, action)),
		);
	const featureOn = (feature: string | undefined) =>
		feature === undefined || features?.includes(feature as never) === true;
	const devices = (topology.data?.devices ?? []).filter((d) => !d.vm);
	return (
		<ConfigShell
			title="Quick actions"
			subtitle={`Choose up to ${MAX_QUICK_ACTIONS}. ${chosen.length} chosen.`}
			icon="zap"
			valid={chosen.length > 0}
			onSave={() => onSave({ actions: chosen })}
			onClose={onClose}
		>
			<fieldset className="hm-choices">
				<legend>Do something</legend>
				{RUN_ACTIONS.filter((a) => featureOn(a.feature)).map((a) => {
					const action = { type: a.type } as QuickAction;
					return (
						<Checkbox
							key={a.type}
							label={a.label}
							checked={has(action)}
							disabled={!has(action) && full}
							onChange={(e) => toggle(action, e.target.checked)}
						/>
					);
				})}
			</fieldset>
			<fieldset className="hm-choices">
				<legend>Open a page</legend>
				{OPEN_PAGES.filter((p) => featureOn(p.feature)).map((p) => {
					const action: QuickAction = {
						type: "open",
						href: p.href,
						label: p.label,
					};
					return (
						<Checkbox
							key={p.href}
							label={p.label}
							checked={has(action)}
							disabled={!has(action) && full}
							onChange={(e) => toggle(action, e.target.checked)}
						/>
					);
				})}
			</fieldset>
			{featureOn("activity") && devices.length > 0 ? (
				<fieldset className="hm-choices">
					<legend>Wake a device</legend>
					{devices.map((d) => {
						const action: QuickAction = { type: "wake", mac: d.mac };
						return (
							<Checkbox
								key={d.mac}
								label={`Wake ${d.displayName}`}
								checked={has(action)}
								disabled={!has(action) && full}
								onChange={(e) => toggle(action, e.target.checked)}
							/>
						);
					})}
				</fieldset>
			) : null}
		</ConfigShell>
	);
};
