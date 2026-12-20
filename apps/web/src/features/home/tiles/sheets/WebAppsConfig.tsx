import { MAX_TILE_APPS, readTileConfig, WebAppsTileConfig } from "@neo/shared";
import { useState } from "react";
import { Checkbox } from "@/components/ui/fields";
import { useCustomApps } from "@/features/desktop/apps-api";
import type { ConfigSheet } from "../registry";
import { ConfigShell } from "./ConfigShell";

/** Which web apps the launcher shows: the ones ticked, or all of them when none is. */
export const WebAppsConfig: ConfigSheet = ({ config, onSave, onClose }) => {
	const apps = useCustomApps(true);
	const [chosen, setChosen] = useState<string[]>(
		() => readTileConfig(WebAppsTileConfig, config)?.appIds ?? [],
	);
	const list = apps.data ?? [];
	return (
		<ConfigShell
			title="Web apps"
			subtitle={`Tick the apps to show (up to ${MAX_TILE_APPS}). None ticked shows all of them.`}
			icon="globe"
			onSave={() => onSave(chosen.length > 0 ? { appIds: chosen } : {})}
			onClose={onClose}
		>
			{apps.isPending ? (
				<p className="dim">Looking for your web apps…</p>
			) : list.length === 0 ? (
				<p className="dim">There are no web apps yet.</p>
			) : (
				<fieldset className="hm-choices">
					<legend className="sr-only">Web apps</legend>
					{list.map((a) => (
						<Checkbox
							key={a.id}
							label={a.title}
							desc={a.url}
							checked={chosen.includes(a.id)}
							disabled={
								!chosen.includes(a.id) && chosen.length >= MAX_TILE_APPS
							}
							onChange={(e) =>
								setChosen((now) =>
									e.target.checked
										? [...now, a.id]
										: now.filter((id) => id !== a.id),
								)
							}
						/>
					))}
				</fieldset>
			)}
		</ConfigShell>
	);
};
