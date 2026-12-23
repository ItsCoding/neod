import { type RiskCode, riskValueText, splitRiskKey } from "@neo/shared";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type ReactNode, useRef } from "react";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/empty";
import { Switch } from "@/components/ui/fields";
import { needsAcknowledgement, RISK_TEXT } from "@/features/docker/risk";
import { offerPrefill } from "@/features/docker/wizard/prefill";
import { trpcClient } from "@/lib/trpc";
import { UNMAINTAINED_NOTE } from "../store-model";
import { DesktopWord } from "./DesktopWord";
import {
	folderChoices,
	folderPath,
	hostOf,
	needsDesktopWord,
	toInstallInput,
	valueChoices,
} from "./state";
import type { StepProps } from "./Wizard";

export interface Installed {
	name: string;
	jobId: string;
	/** What did not work, for the owner. */
	warnings: string[];
	/** The app's own address, to open it; null without one. */
	url: string | null;
}

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
	<div className="sto-cell sto-kv">
		<span>{label}</span>
		<span>{children}</span>
	</div>
);

const plural = (n: number, one: string) =>
	n === 1 ? `1 ${one}` : `${n} ${one}s`;

export function StepReview({
	ctx,
	state,
	update,
	onBack,
	onInstalled,
}: StepProps & {
	onBack: () => void;
	onInstalled: (installed: Installed) => void;
}) {
	const go = useGo();
	const { app, context } = ctx;
	const input = {
		key: app.key,
		name: state.name,
		...valueChoices(state, app),
		folders: folderChoices(state, app, context.locations),
	};
	// What the server would install, checked by the check of the stack editor. It changes nothing.
	const preview = useQuery({
		queryKey: ["catalog", "preview", input],
		queryFn: () => trpcClient.catalog.preview.mutate(input),
		retry: false,
		gcTime: 0,
		refetchOnWindowFocus: false,
	});
	const check = preview.data;
	const errors = check?.issues.filter((i) => i.severity === "error") ?? [];
	const risks: RiskCode[] = check?.risks ?? [];
	const must = risks.filter(needsAcknowledgement);
	const confirmed = must.every((r) => state.acknowledged.includes(r));
	// a desktop with no login of its own, open to anyone, waits for the owner's word as well
	const word = !needsDesktopWord(state, app) || state.desktopAcknowledged;

	const address =
		state.primary === null ? undefined : state.addresses[state.primary];
	const url = address
		? `${address.type === "port" ? "http" : "https"}://${hostOf(address, context)}`
		: null;
	// One install per press: the button cannot send a second one before the first is answered.
	const sent = useRef(false);
	const install = useMutation({
		mutationFn: () =>
			trpcClient.catalog.install.mutate({
				...toInstallInput(state, crypto.randomUUID(), {
					app,
					locations: context.locations,
				}),
				acknowledge: must,
				// the version the ticks were given for
				...(check?.version ? { version: check.version } : {}),
			}),
		onSuccess: (result) => onInstalled({ ...result, url }),
		onError: () => {
			sent.current = false;
			// an app that changed in the store is looked at anew, and ticked anew
			void preview.refetch().then(({ data }) => {
				if (data?.version !== check?.version)
					update((s) => ({ ...s, acknowledged: [] }));
			});
		},
	});

	const volumes = [...new Map(app.folders.map((f) => [f.volume, f])).values()];
	const folders = volumes.flatMap((folder) => {
		const path = folderPath(state, context.locations, folder);
		return path === null ? [] : [{ folder, path }];
	});
	const kept = volumes.length - folders.length;
	const secrets = app.fields.filter((f) => f.type === "generated").length;

	return (
		<>
			<div className="sto-group">
				<Row label="Name">
					{state.name} · {plural(app.services.length, "container")}
				</Row>
				{state.addresses.map((a, i) => (
					<Row
						// biome-ignore lint/suspicious/noArrayIndexKey: the list has no other identity
						key={i}
						label={i === state.primary ? "Its own address" : "Address"}
					>
						<span className="mono">{hostOf(a, context)}</span>
						<br />
						<span className="muted">
							{a.service}:{a.port}
						</span>
					</Row>
				))}
				{state.addresses.length === 0 ? (
					<Row label="Address">none: only reachable by other containers</Row>
				) : null}
			</div>
			<div className="sto-group">
				{folders.map(({ folder, path }) => (
					<Row key={folder.volume} label={folder.label}>
						<span className="mono">{path}</span>
					</Row>
				))}
				{kept > 0 ? <Row label="App data">{plural(kept, "volume")}</Row> : null}
				<Row label="Backups">{state.backup ? "included" : "not included"}</Row>
				{secrets > 0 ? <Row label="Secrets">{secrets} generated</Row> : null}
				{app.files?.length ? (
					<Row label="Files">
						<details>
							<summary>
								{plural(app.files.length, "file")} written into the project
							</summary>
							<ul className="mono">
								{app.files.map((f) => (
									<li key={f.path}>
										{f.path} ({f.bytes} bytes)
									</li>
								))}
							</ul>
							<span className="muted">
								These files are part of the app's project, so it is always
								included in backups.
							</span>
						</details>
					</Row>
				) : null}
				<Row label="Permissions">
					{must.length > 0 ? (
						<Badge kind="warn">extra permissions</Badge>
					) : check ? (
						<Badge kind="success">nothing extra</Badge>
					) : (
						"checking"
					)}
				</Row>
			</div>

			{preview.isPending ? <Skeleton lines={2} /> : null}
			{preview.isError ? (
				<Banner kind="error" title="This cannot be installed">
					{preview.error.message}
				</Banner>
			) : null}
			{errors.length > 0 ? (
				<Banner kind="error" title="This cannot be installed">
					{errors.map((e) => e.message).join(" ")}
				</Banner>
			) : null}

			{app.unmaintained ? (
				<Banner kind="warn" title="Not maintained">
					{UNMAINTAINED_NOTE}
				</Banner>
			) : null}

			{must.length > 0 ? (
				<div className="sto-group sto-risk">
					<div className="sto-cell">
						<h3>{app.name} gets powers beyond a normal container</h3>
						<ul>
							{must.map((risk) => (
								<li key={risk}>
									<b>{RISK_TEXT[risk].title}.</b> {RISK_TEXT[risk].detail}
								</li>
							))}
						</ul>
						{check?.riskKeys?.length ? (
							<ul className="muted mono" style={{ overflowWrap: "anywhere" }}>
								{check.riskKeys.map((key) => {
									const { code, service } = splitRiskKey(key);
									return needsAcknowledgement(code as RiskCode) ? (
										<li key={key}>
											{service}: {riskValueText(key)}
										</li>
									) : null;
								})}
							</ul>
						) : null}
					</div>
					<div className="sto-cell">
						<Switch
							label="I understand and want to give it this access"
							checked={confirmed}
							onChange={(e) =>
								update((s) => ({
									...s,
									acknowledged: e.target.checked ? must : [],
								}))
							}
						/>
					</div>
				</div>
			) : null}
			<DesktopWord ctx={ctx} state={state} update={update} />
			{risks
				.filter((r) => !needsAcknowledgement(r))
				.map((r) => (
					<p key={r} className="sto-note muted">
						{RISK_TEXT[r].title}: {RISK_TEXT[r].detail}
					</p>
				))}

			{check ? (
				<div className="sto-group">
					<div className="sto-cell">
						<details>
							<summary>Compose file</summary>
							<pre className="sto-pre">{check.compose}</pre>
						</details>
						<p className="sto-note muted">
							neod checks what the compose file asks for, not what is inside the
							images. Want more control?{" "}
							<Button
								variant="link"
								onClick={() => {
									offerPrefill({
										name: state.name,
										text: check.compose,
										note: "Passwords and settings are variables in this file: fill them in under Environment.",
									});
									go("/docker/new");
								}}
							>
								Open in the stack editor instead
							</Button>
						</p>
					</div>
				</div>
			) : null}

			{install.isError ? (
				<Banner kind="error" title="Not installed">
					{install.error.message}
				</Banner>
			) : null}
			<div className="sto-actions">
				<Button size="lg" variant="ghost" onClick={onBack}>
					Back
				</Button>
				<Button
					size="lg"
					variant="primary"
					loading={install.isPending}
					disabled={!check || errors.length > 0 || !confirmed || !word}
					onClick={() => {
						if (sent.current) return;
						sent.current = true;
						install.mutate();
					}}
				>
					Install {app.name}
				</Button>
			</div>
		</>
	);
}
