import type { CatalogApp } from "@neo/shared";
import { type ComponentType, useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { useAppLogin } from "@/features/app-access/queries";
import { offerPrefill } from "@/features/docker/wizard/prefill";
import { useGatewayStatus } from "@/features/settings/network/queries";
import { useKeepMounted } from "@/lib/window";
import { useCatalogApp, useCatalogContext, useStackNames } from "../queries";
import { StoreShell } from "../StoreShell";
import { appHref, setupOptions } from "../store-model";
import { Blueprint } from "./Blueprint";
import { InstallProgress } from "./InstallProgress";
import { StepAddresses } from "./StepAddresses";
import { type Installed, StepReview } from "./StepReview";
import { StepSettings } from "./StepSettings";
import { StepStorage } from "./StepStorage";
import { initialState, suggestName, type WizardState } from "./state";
import { STEPS, type Step, stepError, type WizardContext } from "./validate";

export interface StepProps {
	ctx: WizardContext;
	state: WizardState;
	update(change: (state: WizardState) => WizardState): void;
}

const HEADINGS: Record<Step, (app: CatalogApp) => [string, string]> = {
	settings: (app) => [
		"Make it yours",
		`Only what ${app.name} needs from you. Passwords and keys are made for you.`,
	],
	storage: () => [
		"Where your files live",
		"Pick a place, then a folder inside it.",
	],
	address: () => [
		"How to reach it",
		"As many addresses as you like, each pointing at any container and port. Or none.",
	],
	review: () => [
		"Ready to install",
		"Check it once. Everything can be changed later in the stack.",
	],
};

const BODIES: Partial<Record<Step, ComponentType<StepProps>>> = {
	settings: StepSettings,
	storage: StepStorage,
	address: StepAddresses,
};

export function Wizard({ appKey }: { appKey: string }) {
	const app = useCatalogApp(appKey);
	const context = useCatalogContext();
	const names = useStackNames();
	const appLogin = useAppLogin();
	const certificate = useGatewayStatus(appLogin).data?.certificate.state;
	// what the server itself takes for "neod's sign-in is offered"
	const signInOffered =
		appLogin && (certificate === "valid" || certificate === "expiring");
	const failed = app.error ?? context.error ?? names.error;
	const retry = () => {
		app.refetch();
		context.refetch();
		names.refetch();
	};
	if (failed)
		return (
			<StoreShell current="discover">
				<Empty
					icon="alert-circle"
					title="The wizard cannot start"
					text={failed.message}
					actions={<RetryButton onClick={retry} />}
				/>
			</StoreShell>
		);
	if (!app.data || !context.data || !names.data)
		return (
			<StoreShell current="discover">
				<Skeleton kind="rows" lines={4} />
			</StoreShell>
		);
	if (app.data.level === "manual")
		return <Manual app={app.data} taken={names.data} />;
	const choices = app.data.choices ?? [];
	const setup =
		setupOptions(choices).length > 1
			? choices.find((c) => c.key === app.data.key)?.setup
			: undefined;
	return (
		<Steps
			ctx={{
				app: app.data,
				context: context.data,
				taken: names.data,
				signInOffered,
			}}
			setup={setup}
		/>
	);
}

function Manual({ app, taken }: { app: CatalogApp; taken: readonly string[] }) {
	const go = useGo();
	const open = () => {
		offerPrefill({
			name: suggestName(app.appId, taken),
			text: app.compose,
			note: app.manualReason,
		});
		go("/docker/new");
	};
	return (
		<StoreShell current="discover">
			<Empty
				icon="package"
				title="This one you finish yourself"
				text={app.manualReason ?? "neod cannot set this app up for you."}
				actions={
					<Button variant="primary" onClick={open}>
						Open in stack editor
					</Button>
				}
			/>
		</StoreShell>
	);
}

/** What the owner put in, to compare: a field typed and erased again counts as never filled. */
const entered = (state: ReturnType<typeof initialState>) =>
	JSON.stringify(state, (_key, value) => (value === "" ? undefined : value));

function Steps({
	ctx,
	setup,
}: {
	ctx: WizardContext;
	setup: string | undefined;
}) {
	const go = useGo();
	const [first] = useState(() => initialState(ctx.app, ctx.taken));
	const [state, update] = useState(first);
	const [index, setIndex] = useState(0);
	const [installed, setInstalled] = useState<Installed | null>(null);
	// What was typed or chosen, passwords included, is in this component's memory only: it is lost with it.
	useKeepMounted(!installed && entered(state) !== entered(first));
	const step = STEPS[index] ?? STEPS[0];
	if (!step) return null;
	const [title, sub] = HEADINGS[step.id](ctx.app);
	const Body = BODIES[step.id];
	const error = stepError(step.id, state, ctx);
	const back = () =>
		index === 0 ? go(appHref(ctx.app.key)) : setIndex(index - 1);
	return (
		<div className="sto sto-wizard">
			<div className="sto-split">
				<Blueprint
					app={ctx.app}
					state={state}
					context={ctx.context}
					setup={setup}
				/>
				<section className="sto-pane">
					{installed ? (
						<InstallProgress app={ctx.app} installed={installed} />
					) : (
						<>
							<div className="sto-dots">
								{STEPS.map((s, i) => (
									<i
										key={s.id}
										className={
											i < index ? "is-done" : i === index ? "is-on" : undefined
										}
									/>
								))}
								<span>
									{index + 1} of {STEPS.length} · {step.label}
								</span>
							</div>
							<h1>{title}</h1>
							<p className="sto-sub">{sub}</p>
							{Body ? (
								<>
									<Body ctx={ctx} state={state} update={update} />
									{error ? <p className="sto-why">{error}</p> : null}
									<div className="sto-actions">
										<Button size="lg" variant="ghost" onClick={back}>
											Back
										</Button>
										<Button
											size="lg"
											variant="primary"
											disabled={error !== null}
											onClick={() => setIndex(index + 1)}
										>
											Continue
										</Button>
									</div>
								</>
							) : (
								<StepReview
									ctx={ctx}
									state={state}
									update={update}
									onBack={back}
									onInstalled={setInstalled}
								/>
							)}
						</>
					)}
				</section>
			</div>
		</div>
	);
}
