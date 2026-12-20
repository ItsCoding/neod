import { CatalogSource } from "@neo/shared";
import { Empty, Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { AppShelf, sourceLabel } from "./AppRow";
import { useCatalog } from "./queries";
import { StoreShell } from "./StoreShell";
import {
	categoryAlias,
	categoryLabel,
	searchApps,
	sourceApps,
} from "./store-model";

/** The source's name; an address that names none keeps what it says. */
function sourceTitle(name: string): string {
	const source = CatalogSource.safeParse(name);
	return source.success ? sourceLabel(source.data) : name;
}

export type AppListProps =
	| { kind: "all"; query: string }
	| { kind: "installed" }
	| { kind: "category"; name: string }
	| { kind: "source"; name: string };

/** All apps (and the search over them), the installed ones, one category or one source. */
export function AppListPage(props: AppListProps) {
	const { data, isError, error, refetch } = useCatalog();
	const all = data?.apps ?? [];
	const category = props.kind === "category" ? categoryAlias(props.name) : "";
	const apps =
		props.kind === "installed"
			? all.filter((a) => a.installed)
			: props.kind === "category"
				? all.filter((a) => a.category === category)
				: props.kind === "source"
					? sourceApps(all, props.name)
					: searchApps(all, props.query);
	const title =
		props.kind === "installed"
			? "Installed"
			: props.kind === "category"
				? categoryLabel(category)
				: props.kind === "source"
					? sourceTitle(props.name)
					: "All apps";
	let body = <AppShelf apps={apps} />;
	if (isError)
		body = (
			<Empty
				icon="alert-circle"
				title="Could not read the catalog"
				text={error.message}
				actions={<RetryButton onClick={() => refetch()} />}
			/>
		);
	else if (!data) body = <Skeleton kind="rows" lines={6} />;
	else if (apps.length === 0)
		body = (
			<Empty
				icon="package"
				title={props.kind === "installed" ? "Nothing installed yet" : "No apps"}
				text={
					props.kind === "installed"
						? "Apps you install from the store show up here."
						: props.kind === "all" && props.query
							? `Nothing matches "${props.query}".`
							: "The catalog on this server has none here."
				}
			/>
		);
	const query = props.kind === "all" ? props.query : "";
	const href =
		props.kind === "category" || props.kind === "source"
			? `/store/${props.kind}/${props.name}`
			: query
				? `/store/all?q=${encodeURIComponent(query)}`
				: `/store/${props.kind}`;
	return (
		<StoreShell
			current={props.kind === "installed" ? "installed" : "all"}
			list={{ href, title: query ? "Search" : title }}
		>
			<div className="sto-head">
				<h1>{title}</h1>
				{data ? (
					<span className="sto-age">
						{apps.length === 1 ? "1 app" : `${apps.length} apps`}
					</span>
				) : null}
			</div>
			{body}
		</StoreShell>
	);
}
