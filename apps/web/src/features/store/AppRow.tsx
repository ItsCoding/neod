import {
	CATALOG_REPOSITORIES,
	type CatalogSource,
	type CatalogSummary,
} from "@neo/shared";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { AppIcon } from "./AppIcon";
import { appHref, badgesOf, otherSources } from "./store-model";

export const sourceName = Object.fromEntries(
	Object.entries(CATALOG_REPOSITORIES).map(([id, repository]) => [
		id,
		repository.name,
	]),
) as Record<CatalogSource, string>;

export const sourceLabel = (source: CatalogSource) => {
	const repository = CATALOG_REPOSITORIES[source];
	return (
		repository.name +
		(repository.kind === "community" ? " · Community catalog" : "")
	);
};
export function Badges({ app }: { app: Parameters<typeof badgesOf>[0] }) {
	return badgesOf(app).map((b) => (
		<Badge key={b.text} kind={b.tone}>
			{b.text}
		</Badge>
	));
}

/** One app of a list: icon, name, what it is, its badges, and the way to its page. */
export function AppRow({ app, note }: { app: CatalogSummary; note?: string }) {
	const others = otherSources(app);
	return (
		<NavLink className="sto-row" href={appHref(app.key)}>
			<AppIcon app={app} />
			<span className="sto-row-text">
				<b>{app.name}</b>
				<span className="sto-row-sub">{app.summary}</span>
				<span className="sto-row-meta">
					{note ? <span className="sto-row-sub">{note}</span> : null}
					<Badge kind="neutral">
						{sourceLabel(app.source)}
						{others > 0 ? ` +${others}` : ""}
					</Badge>
					<Badges app={app} />
				</span>
			</span>
			<span className="sto-get">{app.installed ? "View" : "Get"}</span>
		</NavLink>
	);
}

export function AppShelf({
	apps,
	note,
}: {
	apps: CatalogSummary[];
	note?: (app: CatalogSummary) => string;
}) {
	return (
		<div className="sto-shelf">
			{apps.map((app) => (
				<AppRow
					key={app.key}
					app={app}
					{...(note ? { note: note(app) } : {})}
				/>
			))}
		</div>
	);
}
