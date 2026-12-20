import type { CatalogDetails, CatalogReadme, CatalogSource } from "@neo/shared";
import { NavLink, useGo } from "@/components/shell/nav";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Field, Select } from "@/components/ui/fields";
import { ago } from "@/lib/ago";
import { AppIcon } from "./AppIcon";
import { Badges, sourceLabel } from "./AppRow";
import { useCatalogApp, useCatalogReadme } from "./queries";
import { Gallery, ReadmeText } from "./Readme";
import { lastStoreList } from "./return-place";
import { StoreShell } from "./StoreShell";
import {
	appHref,
	categoryLabel,
	choiceKey,
	installHref,
	safeHref,
	setupOptions,
	sourceOptions,
	UNMAINTAINED_NOTE,
} from "./store-model";

/** The project's pages: its repository, its documentation and the catalog template the app came from. */
function Links({ links }: { links: CatalogDetails["links"] }) {
	const entries = [
		{ label: "Source code", href: links.repo },
		{ label: "Documentation", href: links.documentation },
		{ label: "Catalog template", href: links.template },
	].flatMap((e) => {
		const href = safeHref(e.href ?? undefined, null);
		return href ? [{ label: e.label, href }] : [];
	});
	if (entries.length === 0) return null;
	return (
		<ul className="sto-links" aria-label="Links">
			{entries.map((e) => (
				<li key={e.label}>
					<a href={e.href} target="_blank" rel="noopener noreferrer">
						{e.label} ↗
					</a>
				</li>
			))}
		</ul>
	);
}

const WHY: Record<Exclude<CatalogReadme["state"], "ok">, string> = {
	none: "This project has no README.",
	offline: "README not available: neod could not reach GitHub just now.",
	"no-source":
		"README not available: the template does not say where the project lives.",
};

function ReadmeSection({ appKey }: { appKey: string }) {
	const readme = useCatalogReadme(appKey);
	const data = readme.data;
	let body: React.ReactNode;
	if (readme.isError)
		body = (
			<p className="muted">README not available: {readme.error.message}</p>
		);
	else if (!data) body = <Skeleton kind="rows" lines={4} />;
	else if (data.state !== "ok")
		body = <p className="muted">{WHY[data.state]}</p>;
	else
		body = (
			<>
				<Gallery images={data.images} />
				<ReadmeText markdown={data.markdown} base={data.base} />
				{data.truncated ? (
					<p className="muted">The README is long: this is the start of it.</p>
				) : null}
				{data.stale && data.fetchedAt !== null ? (
					<p className="muted">
						Shown from a copy fetched {ago(data.fetchedAt, Date.now())}: GitHub
						could not be reached to renew it.
					</p>
				) : null}
			</>
		);
	return (
		<>
			<h2 className="sto-sec">About this app</h2>
			{body}
		</>
	);
}

/** Which template of the app: its setup and its source, each only when there is something to choose. */
function Choices({
	choices,
	appKey,
}: {
	choices: NonNullable<CatalogDetails["choices"]>;
	appKey: string;
}) {
	const go = useGo();
	const current = choices.find((c) => c.key === appKey);
	if (!current) return null;
	const setups = setupOptions(choices);
	const sources = sourceOptions(choices, current.setup);
	const choose = (setup: string, source: CatalogSource) =>
		go(appHref(choiceKey(choices, setup, source)));
	if (setups.length < 2 && sources.length < 2) return null;
	return (
		<div className="sto-choose">
			{setups.length > 1 ? (
				<Field label="Setup" htmlFor="sto-setup">
					<Select
						id="sto-setup"
						options={setups}
						value={current.setup}
						onChange={(e) => choose(e.target.value, current.source)}
					/>
				</Field>
			) : null}
			{sources.length > 1 ? (
				<Field label="Source" htmlFor="sto-source">
					<Select
						id="sto-source"
						options={sources.map((s) => {
							const key = choiceKey(choices, current.setup, s);
							const extra = choices.find((c) => c.key === key);
							return {
								value: s,
								label: `${sourceLabel(s)}${extra?.extraPermissions ? " · Extra permissions" : ""}`,
							};
						})}
						value={current.source}
						onChange={(e) =>
							choose(current.setup, e.target.value as CatalogSource)
						}
					/>
				</Field>
			) : null}
		</div>
	);
}

export function AppPage({ appKey }: { appKey: string }) {
	const app = useCatalogApp(appKey);
	const data = app.data;
	const back = lastStoreList();
	return (
		<StoreShell current="discover">
			<NavLink className="sto-back" href={back.href}>
				‹ {back.title}
			</NavLink>
			{app.isError ? (
				<Empty
					icon="package"
					title="That app is not in the catalog"
					text={app.error.message}
				/>
			) : !data ? (
				<Skeleton kind="rows" lines={4} />
			) : (
				<div className="sto-app">
					<header className="sto-app-head">
						<AppIcon app={data} size="xl" />
						<div>
							<h1>{data.name}</h1>
							<p className="sto-sub">{categoryLabel(data.category)}</p>
							<p className="sto-badges">
								<Badges app={data} />
							</p>
							<NavLink className="btn btn-primary" href={installHref(data.key)}>
								{data.level === "manual" ? "Open in stack editor" : "Get"}
							</NavLink>
						</div>
					</header>
					<dl className="sto-strip">
						<div>
							<dt>Install</dt>
							<dd>
								{data.level === "manual"
									? "Manual"
									: data.level === "guided"
										? "Guided"
										: "Basic"}
							</dd>
						</div>
						<div>
							<dt>Containers</dt>
							<dd>{data.services.length}</dd>
						</div>
						<div>
							<dt>Permissions</dt>
							<dd>{data.extraPermissions ? "Extra" : "None extra"}</dd>
						</div>
					</dl>
					<p className="sto-summary">{data.summary}</p>
					<p className="muted">From {sourceLabel(data.source)}</p>
					{data.choices ? (
						<Choices choices={data.choices} appKey={data.key} />
					) : null}
					<Links links={data.links} />
					{data.notes?.map((note) => (
						<p key={note} className="sto-summary">
							{note}
						</p>
					))}
					{data.manualReason ? (
						<p className="muted">Set up by hand: {data.manualReason}</p>
					) : null}
					{data.unmaintained ? (
						<p className="muted">{UNMAINTAINED_NOTE}</p>
					) : null}
					<ReadmeSection appKey={data.key} />
					<h2 className="sto-sec">What gets installed</h2>
					<ul className="sto-parts">
						{data.services.map((service) => (
							<li key={service.name}>
								<b>{service.name}</b>
								<span className="mono">{service.image ?? "built here"}</span>
							</li>
						))}
					</ul>
					<p className="muted">
						neod checks what the compose file asks for, not what is inside the
						images.
					</p>
				</div>
			)}
		</StoreShell>
	);
}
