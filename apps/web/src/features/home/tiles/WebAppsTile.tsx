import { readTileConfig, type TileSize, WebAppsTileConfig } from "@neo/shared";
import { Icon } from "@/components/icons";
import { useCustomApps } from "@/features/desktop/apps-api";
import { useFeatures } from "@/lib/features";
import { TileHead, TileLoading, TileNote } from "./parts";
import type { TileDef } from "./registry";
import { WebAppsConfig } from "./sheets/WebAppsConfig";

const SHOWN = { "2x1": 4, "2x2": 8, row: 12 } as const;

function WebAppsBody({ size, config }: { size: TileSize; config: unknown }) {
	const on = useFeatures()?.includes("desktop.services") === true;
	const apps = useCustomApps(on);
	const chosen = readTileConfig(WebAppsTileConfig, config)?.appIds;
	if (apps.isError && !apps.data)
		return (
			<TileNote
				icon="globe"
				title="Web apps"
				text="The web apps could not be read."
			/>
		);
	if (!apps.data) return <TileLoading icon="globe" title="Web apps" />;
	const list = (
		chosen && chosen.length > 0
			? chosen.flatMap((id) => apps.data.filter((a) => a.id === id))
			: apps.data
	).slice(0, SHOWN[size as keyof typeof SHOWN] ?? 4);
	return (
		<div className="hm-body">
			<TileHead
				icon="globe"
				title="Web apps"
				aside={`${apps.data.length} apps`}
			/>
			{list.length === 0 ? (
				<p className="hm-empty">
					No web apps yet. Add one from the app drawer.
				</p>
			) : (
				<ul className="hm-launch">
					{list.map((app) => (
						<li key={app.id}>
							{/* a web app is another address: it opens in its own tab, as the Browser app does for an address it does not frame */}
							<a href={app.url} target="_blank" rel="noopener noreferrer">
								<Icon name="globe" />
								<span>{app.title}</span>
							</a>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

export const webAppsTile: TileDef = {
	kind: "web-apps",
	title: "Web apps",
	blurb: "A launcher for your own web apps.",
	icon: "globe",
	sizes: ["2x1", "2x2", "row"],
	defaultSize: "2x1",
	feature: "desktop.services",
	featureOff: "Needs web apps, which are off on this host.",
	component: ({ size, config }) => <WebAppsBody size={size} config={config} />,
	// each app opens itself
	open: () => null,
	configure: WebAppsConfig,
};
