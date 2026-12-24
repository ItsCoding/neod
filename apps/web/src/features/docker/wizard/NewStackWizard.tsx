import type { BoxId, BoxView } from "@neo/shared";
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
import { DONE, isPlainClick, NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { Progress } from "@/components/ui/progress";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { deploymentsHref, stackHref } from "@/features/docker/format";
import {
	refreshVolumes,
	stacksKey,
	useDockerFeatures,
} from "@/features/docker/queries";
import { serviceTargets, targetValue } from "@/features/docker/targets";
import { usePublicHostnames } from "@/features/docker/tunnel";
import {
	isNameConflict,
	messageOf,
	useStacks,
} from "@/features/docker/useStacks";
import { DeployProgress } from "@/features/docker/wizard/DeployProgress";
import { boxDirect } from "@/features/docker/wizard/direct";
import { onPrefill, takePrefill } from "@/features/docker/wizard/prefill";
import { StepDetails } from "@/features/docker/wizard/StepDetails";
import { StepEnvironment } from "@/features/docker/wizard/StepEnvironment";
import { StepPublishing } from "@/features/docker/wizard/StepPublishing";
import { StepReview } from "@/features/docker/wizard/StepReview";
import { StepSource } from "@/features/docker/wizard/StepSource";
import { StepWhere } from "@/features/docker/wizard/StepWhere";
import {
	buildCreateInput,
	initialState,
	STEPS,
	sourceKey,
	stepsFor,
	type WizardState,
} from "@/features/docker/wizard/state";
import { useComposeCheck } from "@/features/docker/wizard/useCheck";
import {
	missingVariables,
	type StepContext,
	validateStep,
} from "@/features/docker/wizard/validate";
import { awayVerdict } from "@/features/docker/wizard/where";
import { firstServiceName } from "@/features/docker/yaml-tools";
import { useReplace } from "@/features/machines/chrome";
import { MachineBoxChip } from "@/features/machines/MachineBox";
import {
	type MachineBoxes,
	useMachineBoxes,
} from "@/features/machines/useMachineBoxes";
import { useAppHost } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { whyNot } from "@/features/settings/boxes/labels";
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

/**
 * The "New stack" page: Source, Details, Environment, Publishing, Review, with Where after Source once there is a second box;
 * then the deploy log.
 */
export function NewStackWizard() {
	const replace = useReplace();
	const native = useAppHost() !== null;
	useScreen({ title: "New stack", subtitle: SUBTITLE });
	const queryClient = useQueryClient();
	const features = useDockerFeatures();
	const retryAfterConfirm = useRetryAfterConfirm();
	const { stacks } = useStacks();
	const hostnames = usePublicHostnames(features.tunnel);
	const readBoxes = useMachineBoxes();
	const [s, setS] = useState<WizardState>(initialState);
	// The pick stays what it is when its computer is removed, or the computers cannot be read any more: nothing is ever
	// made on another computer than the one picked. The wizard holds it back and says so.
	const boxes = useKeptBoxes(readBoxes);
	const steps = stepsFor(boxes.view.multi);
	const stepId = steps[s.step]?.[0];
	/** The step as `validateStep` numbers them: without "Where", which holds itself back. */
	const base = STEPS.findIndex(([id]) => id === stepId);
	const [blocked, setBlocked] = useState<string | null>(null);
	const elsewhere = s.box !== "local";
	const farBox = elsewhere ? boxes.known.get(s.box) : undefined;
	const farName = elsewhere ? (farBox?.name ?? "another computer") : undefined;
	const { gone, held } = holdOf(s.box, boxes, farName);
	// what Publishing holds is left out for another box: it has no web addresses yet
	const sent: WizardState = elsewhere
		? { ...s, publish: false, internal: { ...s.internal, on: false } }
		: s;
	const [message, setMessage] = useState<string | null>(null);
	const [conflict, setConflict] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const [job, setJob] = useState<{
		jobId: string;
		name: string;
		box: string;
	} | null>(null);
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
				return {
					...prev,
					...p,
					...(other
						? { acknowledged: [], direct: { ...prev.direct, on: null } }
						: {}),
				};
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
	// Source checks the file for this server: it is the one step before Where, and no box may keep the owner from getting
	// there. From Where on the file is checked as the picked box takes it.
	const checkFor = elsewhere && stepId !== "source" ? s.box : undefined;
	const {
		check,
		checking,
		error: checkError,
		again: checkAgain,
	} = useComposeCheck(s, {
		box: checkFor,
		hold: checkFor !== undefined && held !== undefined,
	});
	// A step's refusal appears under the form, where the sticky action bar can cover it: bring it into view (P-95).
	const errorRef = useRef<HTMLDivElement>(null);
	// without the box's answer the port it would be made with is not known
	const unchecked =
		elsewhere && !check
			? (checkError ?? "The compose file is still being checked.")
			: undefined;
	// what is said of the computer: at Where when it is not there to be picked any more, and at Review, where a check of
	// it that failed is said too
	const holding =
		held && (stepId === "review" || (gone && stepId === "where"))
			? held
			: stepId === "review" && unchecked
				? (checkError ?? undefined)
				: undefined;
	const checkAgainButton = (
		<Button size="sm" loading={checking} onClick={checkAgain}>
			Check again
		</Button>
	);
	useEffect(() => {
		if (message || holding)
			errorRef.current?.scrollIntoView?.({ block: "center" });
	}, [message, holding]);
	// what was refused belongs to the computer as it was: not to stay once that has changed
	// biome-ignore lint/correctness/useExhaustiveDependencies: `held` is what changed
	useEffect(() => setMessage(null), [held]);

	const direct = farName
		? boxDirect(
				s,
				check,
				stacks.filter((x) => x.box === s.box),
			)
		: undefined;
	const ctx: StepContext = {
		check,
		existing: stacks.map((x) => x.name),
		taken: (hostnames.data ?? []).map((h) => h.hostname),
		...(direct && farName
			? {
					direct: {
						...direct,
						box: farName,
						address: farBox?.address ?? "",
					},
				}
			: {}),
	};
	const allTags = useMemo(() => {
		const counts = new Map<string, number>();
		for (const x of stacks)
			for (const t of x.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
		return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
	}, [stacks]);
	const suggestion = suggest(s);

	const goto = (step: number) => {
		setBlocked(null);
		setMessage(null);
		setS((prev) => ({ ...prev, step }));
		window.scrollTo?.(0, 0);
	};
	const next = () => {
		const result =
			stepId === "where"
				? (gone ?? blocked ?? true)
				: validateStep(base, sent, ctx);
		if (result !== true) {
			setMessage(result);
			return;
		}
		// Variables belong to the source: a different source starts with a clean list.
		if (base === 0) {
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
		if (held || unchecked) return;
		const result = validateStep(4, sent, ctx);
		if (result !== true) {
			setMessage(result);
			return;
		}
		// The Publishing step defaults its targets once the compose check has answered; do the same here when it had not yet.
		const first = serviceTargets(check?.services ?? [])[0];
		const firstTarget = first ? targetValue(first) : "";
		const input = buildCreateInput(
			{
				...sent,
				internal: {
					...sent.internal,
					target: sent.internal.target || firstTarget,
				},
				pub: { ...sent.pub, target: sent.pub.target || firstTarget },
			},
			crypto.randomUUID(),
			check,
			ctx.direct?.value,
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
			refreshVolumes(queryClient);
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
			if (created.jobId)
				setJob({ jobId: created.jobId, name: created.name, box: s.box });
			else replace(stackHref(created.name), DONE);
		} catch (cause) {
			// only a conflict about the name is shown at the name; "box-2 is offline." is one too
			const why = messageOf(cause, "");
			if (neoCode(cause) === "CONFLICT" && isNameConflict(why)) {
				setConflict(why);
				setS((prev) => ({
					...prev,
					step: steps.findIndex(([id]) => id === "details"),
				}));
				setMessage(null);
			} else {
				setMessage(messageOf(cause, "The stack could not be created."));
			}
		} finally {
			setCreating(false);
		}
	};

	const last = s.step === steps.length - 1;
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
					box={job.box === "local" ? undefined : boxes.known.get(job.box)}
					onApproved={(jobId) => setJob({ ...job, jobId })}
					onOpenStack={() => replace(stackHref(job.name))}
					onOpenDeployment={() => replace(deploymentsHref(job.name, job.jobId))}
				/>
			) : (
				<>
					<ol className="dkr-steps" aria-label="Progress">
						{steps.map(([id, label], i) => (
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
								{i < steps.length - 1 ? (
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
								Step {s.step + 1} of {steps.length}
							</b>
							<span>{steps[s.step]?.[1]}</span>
						</div>
						<Progress value={s.step + 1} max={steps.length} thin />
					</div>
					{s.note ? (
						<Banner kind="warn" title="Finish this one by hand">
							{s.note}
						</Banner>
					) : null}
					<div className="dkr-wiz-body">
						{stepId === "where" ? (
							<StepWhere
								s={s}
								check={check}
								boxes={boxes.view}
								picked={s.box}
								onPick={(box) => {
									setMessage(null);
									// ticks are for what was shown, on the box it was shown for
									patch({ box, acknowledged: [] });
								}}
								onBlock={setBlocked}
							/>
						) : base === 0 ? (
							<StepSource
								s={s}
								patch={patch}
								check={check}
								checkError={checkError}
								onKeyAsked={onKeyAsked}
							/>
						) : base === 1 ? (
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
						) : base === 2 ? (
							<StepEnvironment s={s} patch={patch} missing={missing} />
						) : base === 3 ? (
							<StepPublishing
								box={
									farName
										? { name: farName, address: farBox?.address ?? "" }
										: undefined
								}
								direct={direct}
								checkError={checkError}
								// while the box is away nothing is asked: it is checked by itself once it is back
								checkAgain={held ? null : checkAgainButton}
								s={s}
								patch={patch}
								check={check}
								suggestion={suggestion}
								taken={ctx.taken}
							/>
						) : (
							<StepReview
								s={sent}
								patch={patch}
								ctx={ctx}
								checking={checking}
								runsOn={
									boxes.view.multi ? (
										<MachineBoxChip
											machine={{ box: s.box as BoxId }}
											boxes={{ ...boxes.view, byId: boxes.known }}
										/>
									) : undefined
								}
								box={farName}
								goto={(to) =>
									goto(steps.findIndex(([id]) => id === STEPS[to]?.[0]))
								}
							/>
						)}
					</div>
					{holding || message ? (
						// the note about the computer is framed by its own banner
						<div className={holding ? "mt16" : "dkr-wizerr"} ref={errorRef}>
							<Banner
								kind={holding ? "warn" : "error"}
								action={holding && !held ? checkAgainButton : undefined}
							>
								{holding ?? message}
							</Banner>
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
								disabledReason={held ?? unchecked}
								onClick={() => void deploy()}
							>
								{s.deploy ? "Deploy stack" : "Create stack"}
							</Button>
						) : (
							<Button
								variant={
									base === 3 && !sent.publish && !elsewhere
										? "secondary"
										: "primary"
								}
								iconRight="arrow-right"
								onClick={next}
							>
								{base === 3 && !sent.publish && !elsewhere
									? "Skip"
									: "Continue"}
							</Button>
						)}
					</div>
				</>
			)}
		</div>
	);
}

/**
 * The computers as the wizard goes by them. Once there were two, that stays so: when the others are removed, or the list
 * may not be read from here any more (another network), the steps do not shift under the owner, and this server, when
 * it is still known, is what is left to pick. `known` also holds those that are gone, for their names.
 */
function useKeptBoxes(boxes: MachineBoxes) {
	const last = useRef<BoxView[] | null>(null);
	const seen = useRef(new Map<string, BoxView>());
	if (boxes.multi) {
		last.current = boxes.boxes;
		for (const box of boxes.boxes) seen.current.set(box.id, box);
	}
	const kept = last.current;
	const known: ReadonlyMap<string, BoxView> = seen.current;
	if (boxes.multi || !kept) return { view: boxes, known, unreadable: false };
	const local = boxes.local ?? kept.find((b) => b.id === "local");
	// read again for the first time since: as it was
	const list = boxes.pending ? kept : local ? [local] : [];
	const view: MachineBoxes = {
		multi: true,
		boxes: list,
		byId: new Map(list.map((b) => [b.id, b])),
		...(local ? { local } : {}),
	};
	return {
		view,
		known,
		unreadable: !boxes.pending && !boxes.local,
	};
}

/**
 * Why the stack cannot be made on the computer that was picked, though it was. `gone`: it is not there to be picked at
 * all; `held`: that, or it takes no work now. Nothing for this server.
 */
function holdOf(
	picked: string,
	boxes: ReturnType<typeof useKeptBoxes>,
	name: string | undefined,
): { gone?: string | undefined; held?: string | undefined } {
	if (picked === "local") return {};
	const box = boxes.view.byId.get(picked);
	if (!box) {
		const gone = boxes.unreadable
			? "The computers cannot be read from this network. Pick where it should run again."
			: `${name} is not one of your computers any more. Pick where it should run again.`;
		return { gone, held: gone };
	}
	const localName = boxes.view.byId.get("local")?.name ?? "this server";
	const why =
		box.link === "online"
			? awayVerdict(box, localName)?.title
			: whyNot(box, localName);
	return why
		? {
				held: `${why} Nothing you entered is lost: make the stack when ${box.name} is ready, or pick another computer under Where.`,
			}
		: {};
}
