import {
	Fragment,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import "../docker.css";
import { useQueryClient } from "@tanstack/react-query";
import { Icon } from "@/components/icons";
import { isPlainClick, NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { Progress } from "@/components/ui/progress";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { deploymentsHref, stackHref } from "@/features/docker/format";
import { stacksKey, useDockerFeatures } from "@/features/docker/queries";
import { serviceTargets, targetValue } from "@/features/docker/targets";
import { usePublicHostnames } from "@/features/docker/tunnel";
import { messageOf, useStacks } from "@/features/docker/useStacks";
import { DeployProgress } from "@/features/docker/wizard/DeployProgress";
import { onPrefill, takePrefill } from "@/features/docker/wizard/prefill";
import { StepDetails } from "@/features/docker/wizard/StepDetails";
import { StepEnvironment } from "@/features/docker/wizard/StepEnvironment";
import { StepPublishing } from "@/features/docker/wizard/StepPublishing";
import { StepReview } from "@/features/docker/wizard/StepReview";
import { StepSource } from "@/features/docker/wizard/StepSource";
import {
	buildCreateInput,
	initialState,
	STEPS,
	sourceKey,
	type WizardState,
} from "@/features/docker/wizard/state";
import { useComposeCheck } from "@/features/docker/wizard/useCheck";
import {
	missingVariables,
	type StepContext,
	validateStep,
} from "@/features/docker/wizard/validate";
import { firstServiceName } from "@/features/docker/yaml-tools";
import { useReplace } from "@/features/machines/chrome";
import { useAppHost } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useWindowCloseGuard } from "@/lib/window";

/** A name proposed from the chosen source. */
function suggest(s: WizardState): string {
	const raw =
		s.src === "dir"
			? (s.dir.split("/").filter(Boolean).at(-1) ?? "")
			: s.src === "git"
				? (s.git.url.split("/").at(-1) ?? "").replace(/\.git$/, "")
				: (firstServiceName(s.text) ?? "");
	return raw
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/^-+|-+$/g, "");
}

const SUBTITLE =
	"Deploy a compose project. neod handles secrets, internal names and tags around it.";

/** How often an open setup says that it still wants its draft key; the server sweeps a draft after a day without it. */
const KEEP_DRAFT_KEY_MS = 3_600_000;

/** The five-step "New stack" page: Source, Details, Environment, Publishing, Review; then the deploy log. */
export function NewStackWizard() {
	const replace = useReplace();
	const native = useAppHost() !== null;
	useScreen({ title: "New stack", subtitle: SUBTITLE });
	const queryClient = useQueryClient();
	const features = useDockerFeatures();
	const retryAfterConfirm = useRetryAfterConfirm();
	const { stacks } = useStacks();
	const hostnames = usePublicHostnames(features.tunnel);
	const [s, setS] = useState<WizardState>(initialState);
	const [message, setMessage] = useState<string | null>(null);
	const [conflict, setConflict] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const [job, setJob] = useState<{ jobId: string; name: string } | null>(null);
	// In a desktop window, closing a wizard with input asks first (spec 9.1); a deploy that has started is not lost by closing.
	const initial = useRef(JSON.stringify(s));
	useWindowCloseGuard(
		!job && JSON.stringify(s) !== initial.current
			? "This stack has not been created yet. Its input will be lost."
			: null,
	);
	const patch = useCallback(
		(p: Partial<WizardState>) =>
			setS((prev) => {
				// a tick is for the file that was on screen: another file starts without any
				const other =
					(p.text !== undefined && p.text !== prev.text) ||
					(p.src !== undefined && p.src !== prev.src);
				return { ...prev, ...p, ...(other ? { acknowledged: [] } : {}) };
			}),
		[],
	);
	// The deploy key of this setup lives as long as the setup (kept below, past the day the server gives a draft): given up when the wizard is closed or left (every way out
	// unmounts it), or when a new key replaces it. A reload leaves it to the server, which deletes drafts older than a day
	// (looked at every hour). After a create that used the key there is nothing left to drop.
	const keyedDrafts = useRef(new Set<string>());
	const onKeyAsked = useCallback((id: string) => {
		keyedDrafts.current.add(id);
	}, []);
	const draftId = s.git.draftId;
	useEffect(
		() => () => {
			if (!keyedDrafts.current.delete(draftId)) return;
			void trpcClient.stacks.git.dropDraftKey
				.mutate({ draftId })
				.catch(() => undefined);
		},
		[draftId],
	);
	useEffect(() => {
		const keep = setInterval(() => {
			if (!keyedDrafts.current.has(draftId)) return;
			// Server down or signed out for a moment: the next hour tries again.
			void trpcClient.stacks.git.keepDraftKey
				.mutate({ draftId })
				.catch(() => undefined);
		}, KEEP_DRAFT_KEY_MS);
		return () => clearInterval(keep);
	}, [draftId]);
	// A compose file handed over by the App Store goes into the editor; nothing is created until the last step.
	useEffect(() => {
		const apply = () => {
			const offered = takePrefill();
			if (!offered) return;
			setJob(null);
			setMessage(null);
			setS({
				...initialState(),
				name: offered.name,
				touchedName: true,
				text: offered.text,
				note: offered.note,
			});
		};
		apply();
		return onPrefill(apply);
	}, []);
	const { check, checking, error: checkError } = useComposeCheck(s);
	// A step's refusal appears under the form, where the sticky action bar can cover it: bring it into view (P-95).
	const errorRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (message) errorRef.current?.scrollIntoView?.({ block: "center" });
	}, [message]);

	const ctx: StepContext = useMemo(
		() => ({
			check,
			existing: stacks.map((x) => x.name),
			taken: (hostnames.data ?? []).map((h) => h.hostname),
		}),
		[check, stacks, hostnames.data],
	);
	const allTags = useMemo(() => {
		const counts = new Map<string, number>();
		for (const x of stacks)
			for (const t of x.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
		return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
	}, [stacks]);
	const suggestion = suggest(s);

	const goto = (step: number) => {
		setMessage(null);
		setS((prev) => ({ ...prev, step }));
		window.scrollTo?.(0, 0);
	};
	const next = () => {
		const result = validateStep(s.step, s, ctx);
		if (result !== true) {
			setMessage(result);
			return;
		}
		// Variables belong to the source: a different source starts with a clean list.
		if (s.step === 0) {
			const key = sourceKey(s);
			setS((prev) => ({
				...prev,
				envFor: key,
				env: prev.envFor && prev.envFor !== key ? [] : prev.env,
			}));
		}
		goto(s.step + 1);
	};

	const deploy = async () => {
		const result = validateStep(4, s, ctx);
		if (result !== true) {
			setMessage(result);
			return;
		}
		// The Publishing step defaults its targets once the compose check has answered; do the same here when it had not yet.
		const first = serviceTargets(check?.services ?? [])[0];
		const firstTarget = first ? targetValue(first) : "";
		const input = buildCreateInput(
			{
				...s,
				internal: { ...s.internal, target: s.internal.target || firstTarget },
				pub: { ...s.pub, target: s.pub.target || firstTarget },
			},
			crypto.randomUUID(),
			check,
		);
		if (!input) {
			setMessage("The source is not complete.");
			return;
		}
		setCreating(true);
		setMessage(null);
		try {
			const created = await retryAfterConfirm(() =>
				trpcClient.stacks.create.mutate(input),
			);
			void queryClient.invalidateQueries({ queryKey: stacksKey });
			if (s.src === "git") {
				// The auto-deploy mode is a setting of the stack (create takes none): apply it right away.
				await trpcClient.stacks.settings.update
					.mutate({
						name: created.name,
						patch: {
							autoDeploy: { mode: s.git.auto, pollMinutes: s.git.pollMinutes },
						},
					})
					.catch(() => undefined);
			}
			if (created.jobId) setJob({ jobId: created.jobId, name: created.name });
			else replace(stackHref(created.name));
		} catch (cause) {
			if (neoCode(cause) === "CONFLICT") {
				setConflict(messageOf(cause, `${s.name} already exists.`));
				setS((prev) => ({ ...prev, step: 1 }));
				setMessage(null);
			} else {
				setMessage(messageOf(cause, "The stack could not be created."));
			}
		} finally {
			setCreating(false);
		}
	};

	const last = s.step === STEPS.length - 1;
	const missing = missingVariables(
		check,
		s.env.map((r) => r.key).filter(Boolean),
	);

	return (
		<div className="dkr-wiz">
			{native ? null : (
				<PageHeader
					title="New stack"
					subtitle={SUBTITLE}
					crumbs={[
						{ label: "Docker", href: "/docker" },
						{ label: "New stack" },
					]}
				/>
			)}
			{job ? (
				<DeployProgress
					jobId={job.jobId}
					name={job.name}
					onSucceeded={() => replace(stackHref(job.name))}
					onApproved={(jobId) => setJob({ jobId, name: job.name })}
					onOpenStack={() => replace(stackHref(job.name))}
					onOpenDeployment={() => replace(deploymentsHref(job.name, job.jobId))}
				/>
			) : (
				<>
					<ol className="dkr-steps" aria-label="Progress">
						{STEPS.map(([id, label], i) => (
							<Fragment key={id}>
								<li
									className={
										i === s.step ? "is-active" : i < s.step ? "is-done" : ""
									}
									aria-current={i === s.step ? "step" : undefined}
								>
									<b>{i < s.step ? <Icon name="check" size="xs" /> : i + 1}</b>
									<span>{label}</span>
								</li>
								{i < STEPS.length - 1 ? (
									<li
										aria-hidden="true"
										className={`bar${i < s.step ? " is-done" : ""}`}
									/>
								) : null}
							</Fragment>
						))}
					</ol>
					<div className="dkr-stepp">
						<div>
							<b>
								Step {s.step + 1} of {STEPS.length}
							</b>
							<span>{STEPS[s.step]?.[1]}</span>
						</div>
						<Progress value={s.step + 1} max={STEPS.length} thin />
					</div>
					{s.note ? (
						<Banner kind="warn" title="Finish this one by hand">
							{s.note}
						</Banner>
					) : null}
					<div className="dkr-wiz-body">
						{s.step === 0 ? (
							<StepSource
								s={s}
								patch={patch}
								check={check}
								checkError={checkError}
								onKeyAsked={onKeyAsked}
							/>
						) : s.step === 1 ? (
							<StepDetails
								s={s}
								patch={(p) => {
									if (conflict) setConflict(null);
									patch(p);
								}}
								existing={ctx.existing}
								allTags={allTags}
								suggestion={suggestion}
								conflict={conflict}
							/>
						) : s.step === 2 ? (
							<StepEnvironment s={s} patch={patch} missing={missing} />
						) : s.step === 3 ? (
							<StepPublishing
								s={s}
								patch={patch}
								check={check}
								suggestion={suggestion}
								taken={ctx.taken}
							/>
						) : (
							<StepReview
								s={s}
								patch={patch}
								ctx={ctx}
								checking={checking}
								goto={goto}
							/>
						)}
					</div>
					{message ? (
						<div className="dkr-wizerr" ref={errorRef}>
							<Banner kind="error">{message}</Banner>
						</div>
					) : null}
					<div className="actionbar">
						{s.step > 0 ? (
							<Button icon="arrow-left" onClick={() => goto(s.step - 1)}>
								Back
							</Button>
						) : (
							<Button variant="ghost" asChild>
								<NavLink
									href="/docker"
									onClick={(event) => {
										// In the Docker app the stacks take the place of the wizard: nothing steps back into it.
										if (
											event.defaultPrevented ||
											!native ||
											!isPlainClick(event)
										)
											return;
										event.preventDefault();
										replace("/docker");
									}}
								>
									Cancel
								</NavLink>
							</Button>
						)}
						<span className="grow" />
						{last ? (
							<Button
								variant="primary"
								icon="rocket"
								loading={creating}
								onClick={() => void deploy()}
							>
								{s.deploy ? "Deploy stack" : "Create stack"}
							</Button>
						) : (
							<Button
								variant={s.step === 3 && !s.publish ? "secondary" : "primary"}
								iconRight="arrow-right"
								onClick={next}
							>
								{s.step === 3 ? (s.publish ? "Continue" : "Skip") : "Continue"}
							</Button>
						)}
					</div>
				</>
			)}
		</div>
	);
}
