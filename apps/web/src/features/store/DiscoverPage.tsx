import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { AppIcon } from "./AppIcon";
import { AppShelf } from "./AppRow";
import { useCatalog, useRefreshCatalog } from "./queries";
import { StoreShell } from "./StoreShell";
import {
	appHref,
	catalogAge,
	categoriesOf,
	categoryHref,
	hueOf,
	newApps,
	pickApps,
} from "./store-model";

const HERO_LABELS = ["Featured", "Start here"];
const SHELF = 6;

export function DiscoverPage() {
	const { data, isError, error, refetch } = useCatalog();
	const refresh = useRefreshCatalog();
	const button = (
		<Button
			size="sm"
			loading={refresh.isPending || data?.refreshing === true}
			onClick={() => refresh.mutate()}
		>
			Refresh
		</Button>
	);
	let body = <Skeleton kind="rows" lines={4} />;
	if (isError)
		body = (
			<Empty
				icon="alert-circle"
				title="Could not read the catalog"
				text={error.message}
				actions={<RetryButton onClick={() => refetch()} />}
			/>
		);
	else if (data && data.apps.length === 0)
		body = (
			<Empty
				icon="package"
				title="No apps yet"
				text={data.stale ?? "Refresh reads the catalog from the internet."}
				actions={button}
			/>
		);
	else if (data) {
		const heroes = pickApps(data.apps, data.featured).slice(0, 2);
		const fresh = newApps(data.apps).slice(0, SHELF);
		const starters = pickApps(data.apps, data.starters).slice(0, SHELF * 2);
		body = (
			<>
				{heroes.length > 0 ? (
					<div className="sto-heroes">
						{heroes.map((app, i) => (
							<NavLink
								key={app.key}
								className="sto-hero"
								href={appHref(app.key)}
								style={{ "--h": hueOf(app.key) } as React.CSSProperties}
							>
								<small>{HERO_LABELS[i]}</small>
								<h2>{app.summary}</h2>
								<span className="sto-hero-foot">
									<AppIcon app={app} size="sm" />
									<b>{app.name}</b>
									<span className="sto-get">
										{app.installed ? "View" : "Get"}
									</span>
								</span>
							</NavLink>
						))}
					</div>
				) : null}
				{fresh.length > 0 ? (
					<>
						<h2 className="sto-sec">New in the catalogs</h2>
						<AppShelf apps={fresh} />
					</>
				) : null}
				{starters.length > 0 ? (
					<>
						<h2 className="sto-sec">Good first apps</h2>
						<AppShelf apps={starters} />
					</>
				) : null}
				<h2 className="sto-sec">Browse by category</h2>
				<div className="sto-cats">
					{categoriesOf(data.apps).map((c) => (
						<NavLink
							key={c.name}
							className="sto-cat"
							href={categoryHref(c.name)}
							style={{ "--h": hueOf(c.name) } as React.CSSProperties}
						>
							<Icon name={c.icon} size="lg" />
							<b>{c.label}</b>
							<span>{c.count === 1 ? "1 app" : `${c.count} apps`}</span>
						</NavLink>
					))}
				</div>
			</>
		);
	}
	return (
		<StoreShell current="discover" list={{ href: "/store", title: "Discover" }}>
			<div className="sto-head">
				<h1>Discover</h1>
				{data && data.apps.length > 0 ? (
					<span className="sto-age">
						{catalogAge(data, Date.now())}
						{button}
					</span>
				) : null}
			</div>
			{data?.stale && data.apps.length > 0 ? (
				<Banner kind="warn" title="The catalog could not be refreshed">
					{data.stale} You still see the last good copy.
				</Banner>
			) : null}
			{data && data.failed.length > 0 ? (
				<details className="sto-failed">
					<summary>
						{data.failed.length === 1
							? "1 template could not be converted"
							: `${data.failed.length} templates could not be converted`}
					</summary>
					<ul>
						{data.failed.map((f) => (
							<li key={f.file}>
								<span className="mono">{f.file}</span>: {f.reason}
							</li>
						))}
					</ul>
				</details>
			) : null}
			{refresh.isError ? (
				<Banner kind="error" title="Refresh failed">
					{refresh.error.message}
				</Banner>
			) : null}
			{body}
		</StoreShell>
	);
}
