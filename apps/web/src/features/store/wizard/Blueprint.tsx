import type { CatalogApp } from "@neo/shared";
import { AppIcon } from "../AppIcon";
import { sourceLabel } from "../AppRow";
import {
	type AddressDraft,
	type CatalogContext,
	folderPath,
	hostOf,
	type WizardState,
} from "./state";

const KIND: Record<AddressDraft["type"], string> = {
	home: "Home address",
	public: "Public",
	custom: "Custom domain",
	port: "Direct port",
};

/** The picture beside the steps: addresses, containers and folders as the wizard would make them. */
export function Blueprint({
	app,
	state,
	context,
	setup,
}: {
	app: CatalogApp;
	state: WizardState;
	context: CatalogContext;
	/** The chosen setup, when the app has more than one. */
	setup?: string | undefined;
}) {
	const volumes = [...new Map(app.folders.map((f) => [f.volume, f])).values()];
	const paths = volumes.flatMap((folder) => {
		const path = folderPath(state, context.locations, folder);
		return path === null ? [] : [{ folder, path }];
	});
	const kept = volumes.length - paths.length;
	return (
		<aside className="sto-dev" aria-label="What gets installed">
			<div className="sto-brand">
				<AppIcon app={app} size="sm" />
				<span>
					{app.name}
					<small>
						{setup ? `${setup} · ` : ""}from {sourceLabel(app.source)}
					</small>
				</span>
			</div>
			<div className="sto-map">
				<div className="sto-nodes">
					{state.addresses.length === 0 ? (
						<div className="sto-node muted">
							No address. Only reachable by other containers.
						</div>
					) : (
						state.addresses.map((a, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: the list has no other identity
							<div className="sto-node" key={i}>
								<small>
									{KIND[a.type]} → {a.service}:{a.port ?? "?"}
								</small>
								<span className="mono">{hostOf(a, context)}</span>
							</div>
						))
					)}
				</div>
				<div className="sto-wire" />
				<div className="sto-boxes">
					{app.services.map((s) => (
						<div
							className={
								s.name === app.web?.service
									? "sto-node sto-node-main"
									: "sto-node"
							}
							key={s.name}
						>
							<span className="mono">{s.name}</span>
							<small>{s.ports[0] ? `:${s.ports[0]}` : " "}</small>
						</div>
					))}
				</div>
				{volumes.length > 0 ? <div className="sto-wire" /> : null}
				<div className="sto-nodes">
					{paths.map(({ folder, path }) => (
						<div className="sto-node" key={folder.volume}>
							<small>{folder.label}</small>
							<span className="mono">{path}</span>
						</div>
					))}
					{kept > 0 ? (
						<div className="sto-node">
							<small>App data</small>
							<span className="mono">
								{kept === 1 ? "1 volume" : `${kept} volumes`}, managed by neod
							</span>
						</div>
					) : null}
				</div>
			</div>
			<dl className="sto-facts">
				<dt>Server</dt>
				<dd>{context.serverAddress || "this server"}</dd>
				<dt>Permissions</dt>
				<dd>Checked at review</dd>
			</dl>
		</aside>
	);
}
