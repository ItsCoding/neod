import type {
	BoxView,
	HostCapacity,
	IsoImage,
	Machine,
	Preset,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	type ComponentProps,
	Fragment,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Icon } from "@/components/icons";
import { isPlainClick, NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/empty";
import { PageHeader } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { useMachinesChrome, useReplace } from "@/features/machines/chrome";
import {
	refreshCapacity,
	useCapacity,
	useIsoList,
} from "@/features/machines/queries";
import { useMachines } from "@/features/machines/useMachines";
import { useWideLayout } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { SSH_KEYS_QUERY_KEY } from "@/features/settings/KeyTable";
import { neoCode } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { useKeepMounted, useWindowCloseGuard } from "@/lib/window";
import "@/features/machines/machines.css";
import { capacityOn, placeText, usePlaces } from "@/features/machines/places";
import {
	type MachineBoxes,
	useMachineBoxes,
} from "@/features/machines/useMachineBoxes";
import { CreateProgress } from "@/features/machines/wizard/CreateProgress";
import {
	chosenKey,
	firstStartError,
	givesUser,
	signInText,
} from "@/features/machines/wizard/first-start";
import { StepDisk } from "@/features/machines/wizard/StepDisk";
import { StepHardware } from "@/features/machines/wizard/StepHardware";
import { StepNetwork } from "@/features/machines/wizard/StepNetwork";
import { StepOs } from "@/features/machines/wizard/StepOs";
import { StepReview } from "@/features/machines/wizard/StepReview";
import { StepSource } from "@/features/machines/wizard/StepSource";
import { StepStart } from "@/features/machines/wizard/StepStart";
import { StepWhere, verdictsFor } from "@/features/machines/wizard/StepWhere";
import {
	defaultImage,
	fromDiskImage,
	imageOf,
	initialState,
	isUsable,
	OS_DEFAULTS,
	type Source,
	smallestDiskGiB,
	stepsFor,
	suggestName,
	toCreateInput,
	type WizardState,
	wantsIdentity,
	withImage,
} from "@/features/machines/wizard/state";
import { useRooms } from "@/features/machines/wizard/useRooms";
import { type Step, stepError } from "@/features/machines/wizard/validate";
import { whereGate } from "@/features/machines/wizard/where";

/** Link parameters of `/machines/new`: `?source=`, `?image=` (library image), `?system=` (ready system) and `?clone=` (machine to clone). */
export type NewMachineSearch = {
	source?: Source;
	image?: string;
	system?: string;
	clone?: string;
};

const SOURCE_VALUES: readonly string[] = [
	"ready",
	"iso",
	"blank",
	"import",
	"clone",
];

export function validateNewMachineSearch(
	search: Record<string, unknown>,
): NewMachineSearch {
	return {
		source:
			typeof search.source === "string" && SOURCE_VALUES.includes(search.source)
				? (search.source as Source)
				: undefined,
		image: typeof search.image === "string" ? search.image : undefined,
		system: typeof search.system === "string" ? search.system : undefined,
		clone: typeof search.clone === "string" ? search.clone : undefined,
	};
}

const STEP_LABEL: Record<Step, string> = {
	source: "Source",
	os: "Guest OS",
	hardware: "Hardware",
	start: "First start",
	disk: "Disk",
	where: "Where",
	network: "Network",
	review: "Review",
};

/**
 * The box a wizard that leaves "Clone" keeps: a clone's box was its source's, not a choice made at Where, so it does not carry over
 * (the Where step starts from this box). Any other source keeps what was picked.
 */
const leftClone = (s: WizardState): string =>
	s.source === "clone" ? "local" : s.box;

/** The box of a clone whose source is not in the list any more: no box has this id, so the clone is held, not made here. */
const SOURCE_GONE = "";

/** A CONFLICT about the name sends the person back to Hardware; any other conflict stays on Review. */
const isNameConflict = (message: string) =>
	/name|already exists/i.test(message);

/**
 * A link back to the machine list. In the native shell it takes the place of the wizard (nothing steps back into a wizard
 * that was left), elsewhere it is a plain link.
 */
function ListLink({ onClick, ...props }: Omit<ComponentProps<"a">, "href">) {
	const replace = useReplace();
	const { native } = useMachinesChrome();
	return (
		<NavLink
			{...props}
			href="/machines"
			onClick={(event) => {
				onClick?.(event);
				if (event.defaultPrevented || !native || !isPlainClick(event)) return;
				event.preventDefault();
				replace("/machines");
			}}
		/>
	);
}

/** The header of the phone sheet (the wizard fills the screen below 720 px, as the click dummy's dialog does). */
function SheetHeader({ subtitle }: { subtitle: string }) {
	return (
		<div className="dlg-h">
			<span className="dlg-icon">
				<Icon name="monitor" />
			</span>
			<div>
				<h2>New machine</h2>
				<p>{subtitle}</p>
			</div>
			<Button
				className="dlg-x"
				variant="ghost"
				size="sm"
				iconOnly
				aria-label="Close"
				asChild
			>
				<ListLink>
					<Icon name="x" />
				</ListLink>
			</Button>
		</div>
	);
}

export function NewMachineWizard({ search }: { search: NewMachineSearch }) {
	const { machines, status, error: listError, retry } = useMachines();
	const capacity = useCapacity();
	const isos = useIsoList();
	const boxes = useMachineBoxes();
	const { native } = useMachinesChrome();
	const features = useFeatures();
	useScreen({
		title: "New machine",
		subtitle: "Step by step, with sensible defaults",
	});

	const failure = capacity.error ?? isos.error ?? listError;
	if (failure) {
		return (
			<>
				{native ? null : <PageHeader title="New machine" />}
				<Banner
					kind="error"
					title="Could not load the host"
					action={
						<RetryButton
							loading={capacity.isFetching || isos.isFetching}
							onClick={() => {
								void capacity.refetch();
								void isos.refetch();
								retry();
							}}
						/>
					}
				>
					{failure.message || "The host did not answer. Try again in a moment."}
				</Banner>
			</>
		);
	}
	// the boxes too: with a second box the steps differ (Where), and they must not change under the owner's feet
	if (status === "loading" || !capacity.data || !isos.data || boxes.pending) {
		return (
			<>
				{native ? null : <PageHeader title="New machine" />}
				<Card>
					<Skeleton lines={5} />
				</Card>
			</>
		);
	}
	return (
		<WizardForm
			search={search}
			machines={machines}
			capacity={capacity.data}
			isos={isos.data}
			boxes={boxes}
			ready={features?.includes("machines.iso-url") === true}
		/>
	);
}

function WizardForm({
	search,
	machines,
	capacity: localCapacity,
	isos,
	boxes,
	ready,
}: {
	search: NewMachineSearch;
	machines: Machine[];
	/** What this box has free (the other boxes are asked for theirs, see `useRooms`). */
	capacity: HostCapacity;
	isos: IsoImage[];
	boxes: MachineBoxes;
	/** Ready systems are offered. */
	ready: boolean;
}) {
	const replace = useReplace();
	const queryClient = useQueryClient();
	const { native } = useMachinesChrome();
	const wide = useWideLayout();
	// The page header and its breadcrumb are the classic page's; the full-screen sheet is the classic phone's. In the native
	// shell the title bar names the screen and the card stays a card in every width.
	const header = wide && !native;
	const sheet = !wide && !native;
	const taken = machines.map((m) => m.name);
	const [chosen, setState] = useState<WizardState>(() =>
		initialState({
			source: search.source === "ready" && !ready ? undefined : search.source,
			image: search.image,
			system: search.system,
			clone: search.clone,
			taken,
			isos,
			machines,
			bridged: localCapacity.bridges.includes("br0"),
			natAvailable: localCapacity.natAvailable,
		}),
	);
	const state = useMemo(
		() => withImage(chosen, isos, localCapacity.arch),
		[chosen, isos, localCapacity.arch],
	);
	// The password of the new user is held apart from the state, sent once and forgotten: it is in no address, no store and no log.
	const [password, setPassword] = useState("");
	// Only that there was one: a job that failed took it along, and no machine is made without it unless the owner says so.
	const [passwordLost, setPasswordLost] = useState(false);
	useKeepMounted(password !== "");
	const keyList = useQuery({
		queryKey: SSH_KEYS_QUERY_KEY,
		queryFn: () => trpcClient.sshKeys.list.query(),
		// a server without its key vault answers with an error: then there is a key to paste, or a password
		retry: false,
		enabled: fromDiskImage(state.source),
	});
	const keys = keyList.data ?? [];
	const image = imageOf(state, isos);
	const user = givesUser(state, image);
	const identity = wantsIdentity(state, isos, machines);
	// With a second box: the box the machine will run on (a clone stays on the box of its source), what each box has free, and
	// the Where step. The steps after Disk and the machine itself use the room and the networks of that box.
	// If the other boxes are removed while the wizard is open, it stays a two-box wizard (the Where step stays, so the steps do not
	// shift under the owner) with this box alone to pick, and a machine that was meant for a removed box is held back, never made
	// here without saying so.
	const lastBoxes = useRef<BoxView[] | null>(null);
	if (boxes.multi) lastBoxes.current = boxes.boxes;
	const keptBoxes = lastBoxes.current;
	const removedBoxes = !boxes.multi && keptBoxes !== null;
	const twoBoxes = boxes.multi || removedBoxes;
	const boxList: BoxView[] = boxes.multi
		? boxes.boxes
		: (keptBoxes?.filter((b) => b.id === "local") ?? []);
	// A clone whose source went away with its box (removed) has no box: it is held below, never made on this box instead.
	const boxId =
		state.source === "clone"
			? (machines.find((m) => m.name === state.cloneOf)?.box ??
				(twoBoxes ? SOURCE_GONE : "local"))
			: // with one box there is no other place to make it
				twoBoxes
				? state.box
				: "local";
	const places = usePlaces().data;
	const hereCapacity = capacityOn(localCapacity, places, state.place);
	const rooms = useRooms({
		boxes: boxList,
		capacity: hereCapacity,
		image:
			state.image && state.source === "iso"
				? { name: state.image, kind: "iso" }
				: state.image && fromDiskImage(state.source)
					? { name: state.image, kind: "import" }
					: null,
		isos,
		enabled: twoBoxes,
	});
	const capacity = rooms.get(boxId)?.capacity ?? hereCapacity;
	const steps = stepsFor(state.source, twoBoxes, state.os);
	const checkFit = !(twoBoxes && state.source !== "clone");
	const chosenBox = boxList.find((b) => b.id === boxId);
	const whereVerdictOfPick = twoBoxes
		? verdictsFor(boxList, rooms, {
				memoryMiB: state.memoryMiB,
				diskGiB: state.diskGiB,
				vcpus: state.vcpus,
			}).get(boxId)
		: undefined;
	const [step, setStep] = useState(0);
	const [stepMessage, setStepMessage] = useState<string | null>(null);
	const [serverNameError, setServerNameError] = useState<string | null>(null);
	const [createError, setCreateError] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const bodyRef = useRef<HTMLDivElement>(null);
	const [job, setJob] = useState<{
		jobId: string;
		name: string;
		/** It lands on the console, else on the machine's page. */
		console: boolean;
	} | null>(null);
	/** Fixed for one Create attempt, so a retry after a dropped connection is applied once. */
	const opId = useRef<string | null>(null);
	// In a desktop window, closing a wizard with input asks first (spec 9.1); a machine that is being created is not lost by closing.
	const initial = useRef(JSON.stringify(chosen));
	useWindowCloseGuard(
		!job && (step > 0 || JSON.stringify(chosen) !== initial.current)
			? "This machine has not been created yet. Its input will be lost."
			: null,
	);

	const current = steps[step] ?? steps[0];

	// A step that says "not yet" scrolls what is wrong into view: the message, or the field that shows it (the footer stays put, so the step may be longer than the screen).
	// biome-ignore lint/correctness/useExhaustiveDependencies: runs when a message or error appears
	useEffect(() => {
		if (!stepMessage && !createError) return;
		bodyRef.current
			?.querySelector('[data-wiz-error], [aria-invalid="true"], .mch-fit.is-no')
			?.scrollIntoView?.({ block: "center", behavior: "smooth" });
	}, [stepMessage, createError]);

	function patch(next: Partial<WizardState>) {
		setState((s) => ({ ...s, ...next }));
		setStepMessage(null);
		if ("name" in next) setServerNameError(null);
	}

	function onSourceChange(source: Source) {
		setStepMessage(null);
		setState((before) => {
			// what was said of one image or machine is not said of another
			const s = { ...before, withUser: null, ownIdentity: null };
			if (source === "ready") {
				const defaults = OS_DEFAULTS.linux;
				return {
					...s,
					source,
					os: "linux",
					...(s.os === "linux"
						? {}
						: {
								vcpus: defaults.vcpus,
								memoryMiB: defaults.memoryMiB,
								diskGiB: defaults.diskGiB,
								name: suggestName("linux", taken),
							}),
					image: null,
					cloneOf: null,
					box: leftClone(s),
				};
			}
			if (source === "clone") {
				const from = machines.find(
					(m) => m.name === (s.cloneOf ?? machines[0]?.name),
				);
				if (!from) return { ...s, source, cloneOf: null };
				const os: Preset = from.preset ?? "other";
				return {
					...s,
					source,
					cloneOf: from.name,
					os,
					vcpus: from.vcpus,
					memoryMiB: from.memoryMiB,
					diskGiB: Math.max(
						s.diskGiB,
						Math.ceil(from.diskCapacityBytes / 1024 ** 3),
					),
					name: suggestName(os, taken),
					image: null,
				};
			}
			if (source === "iso")
				return {
					...s,
					source,
					image: defaultImage(s.os, isos),
					cloneOf: null,
					box: leftClone(s),
				};
			if (source === "import") {
				const first = isos.find((i) => i.kind === "disk-image" && isUsable(i));
				return {
					...s,
					source,
					image: first?.name ?? null,
					cloneOf: null,
					box: leftClone(s),
				};
			}
			return { ...s, source, image: null, cloneOf: null, box: leftClone(s) };
		});
		setStep(0);
	}

	function onOsChange(os: Preset) {
		const defaults = OS_DEFAULTS[os];
		setStepMessage(null);
		setState((s) => ({
			...s,
			os,
			vcpus: defaults.vcpus,
			memoryMiB: defaults.memoryMiB,
			diskGiB: defaults.diskGiB,
			name: suggestName(os, taken),
			image: s.source === "iso" ? defaultImage(os, isos) : s.image,
		}));
	}

	// Where and Review hold Next and Create back while the box that is picked cannot take the machine, or is not there any more
	// (with the reason, as the approved mock does); a clone waits only while its box is away
	const nextWhy = whereGate({
		step: current as Step,
		clone: state.source === "clone",
		twoBoxes,
		verdict: whereVerdictOfPick,
	});

	function pickBox(id: string) {
		const room = rooms.get(id)?.capacity;
		setStepMessage(null);
		setState((s) => ({
			...s,
			box: id,
			// a data disk is one of this server
			...(id === "local" ? {} : { place: "system" as const }),
			// the networks are the box's own: the LAN bridge when it has one, else NAT
			...(room
				? {
						network:
							room.bridges.includes("br0") || !room.natAvailable
								? ("bridge" as const)
								: ("nat" as const),
					}
				: {}),
		}));
	}

	function next() {
		const error = stepError(current as Step, state, {
			capacity,
			taken,
			checkFit,
			firstStart: user
				? firstStartError(state, keys, password, passwordLost)
				: null,
		});
		if (error) {
			setStepMessage(error);
			return;
		}
		setStepMessage(null);
		if (step === steps.length - 1) {
			void create();
		} else {
			setStep(step + 1);
		}
	}

	async function create() {
		if (creating || nextWhy) return;
		if (user && passwordLost && password === "") {
			setStep(steps.indexOf("start"));
			return;
		}
		setCreateError(null);
		setCreating(true);
		opId.current ??= crypto.randomUUID();
		try {
			const { jobId } = await trpcClient.machines.create.mutate(
				toCreateInput({ ...state, box: boxId }, opId.current, isos, {
					machines,
					keys,
					password,
				}),
			);
			setPasswordLost(user && password !== "");
			setPassword("");
			setJob({
				jobId,
				name: state.name,
				// the page of a machine with a first start says how far that is
				console: state.startAfter && !user,
			});
		} catch (error) {
			const message =
				error instanceof Error && error.message
					? error.message
					: "The machine could not be created. Try again.";
			// The server answered, so this attempt is over: a new attempt gets a new opId.
			if (neoCode(error) !== undefined) opId.current = null;
			if (neoCode(error) === "CONFLICT" && isNameConflict(message)) {
				setServerNameError(message);
				setStep(steps.indexOf("hardware"));
			} else {
				setCreateError(message);
			}
		} finally {
			setCreating(false);
		}
	}

	if (job) {
		return (
			<>
				{header ? <PageHeader title="New machine" subtitle="Creating" /> : null}
				<section
					className="card mch-wiz"
					aria-label="New machine"
					data-phone={sheet ? "full" : undefined}
				>
					{sheet ? <SheetHeader subtitle="Creating" /> : null}
					<div className="dlg-b">
						<CreateProgress
							jobId={job.jobId}
							name={job.name}
							onSucceeded={() => {
								// the new machine takes threads, memory and disk: the sidebar's capacity follows without a reload
								void refreshCapacity(queryClient);
								replace(
									`/machines/${encodeURIComponent(job.name)}${job.console ? "/console" : ""}`,
								);
							}}
							onBack={() => {
								setJob(null);
								opId.current = null;
								if (user && passwordLost) setStep(steps.indexOf("start"));
							}}
						/>
					</div>
				</section>
			</>
		);
	}

	const last = step === steps.length - 1;
	return (
		<>
			{header ? (
				<PageHeader
					title="New machine"
					subtitle="Step by step, with sensible defaults"
					crumbs={[
						{ label: "Machines", href: "/machines" },
						{ label: "New machine" },
					]}
				/>
			) : null}
			<section
				className="card mch-wiz"
				aria-label="New machine"
				data-phone={sheet ? "full" : undefined}
			>
				{sheet ? (
					<SheetHeader subtitle="Step by step, with sensible defaults" />
				) : null}
				<div className="dlg-steps">
					{steps.map((s, i) => (
						<Fragment key={s}>
							{i > 0 ? (
								<i className={`bar${i <= step ? " is-done" : ""}`} />
							) : null}
							<span
								className={`st${i === step ? " is-active" : ""}${i < step ? " is-done" : ""}`}
								aria-current={i === step ? "step" : undefined}
							>
								<b>{i + 1}</b>
								<span>{STEP_LABEL[s]}</span>
							</span>
						</Fragment>
					))}
				</div>
				<div className="dlg-b" ref={bodyRef}>
					{current === "source" ? (
						<StepSource
							state={state}
							onSourceChange={onSourceChange}
							onChange={patch}
							isos={isos}
							machines={machines}
							boxes={twoBoxes ? boxList : undefined}
							ready={ready}
							arch={localCapacity.arch}
							identity={identity}
						/>
					) : null}
					{current === "os" ? (
						<StepOs state={state} capacity={capacity} onOsChange={onOsChange} />
					) : null}
					{current === "hardware" ? (
						<StepHardware
							state={state}
							capacity={capacity}
							taken={taken}
							serverError={serverNameError}
							onChange={patch}
						/>
					) : null}
					{current === "start" ? (
						<StepStart
							state={state}
							image={image}
							keys={keys}
							password={password}
							onPassword={(text) => {
								setPassword(text);
								setStepMessage(null);
							}}
							passwordLost={passwordLost}
							onNoPassword={() => {
								setPasswordLost(false);
								setStepMessage(null);
							}}
							identity={identity}
							onChange={patch}
						/>
					) : null}
					{current === "disk" ? (
						<StepDisk
							state={state}
							capacity={capacity}
							places={boxId === "local" ? places : undefined}
							boxLater={twoBoxes && state.source !== "clone"}
							smallest={smallestDiskGiB(state, isos)}
							sizeUnknown={
								fromDiskImage(state.source) && image?.virtualBytes === undefined
							}
							onChange={patch}
						/>
					) : null}
					{current === "where" ? (
						<StepWhere
							boxes={boxList}
							rooms={rooms}
							need={{
								memoryMiB: state.memoryMiB,
								diskGiB: state.diskGiB,
								vcpus: state.vcpus,
							}}
							picked={boxId}
							onPick={pickBox}
						/>
					) : null}
					{current === "network" ? (
						<StepNetwork state={state} capacity={capacity} onChange={patch} />
					) : null}
					{current === "review" ? (
						<StepReview
							state={state}
							capacity={capacity}
							placeName={
								boxId === "local" && state.place !== "system"
									? placeText(state.place, places)
									: undefined
							}
							boxName={twoBoxes ? chosenBox?.name : undefined}
							fit={
								twoBoxes && whereVerdictOfPick
									? `${whereVerdictOfPick.title} ${whereVerdictOfPick.text}`
									: undefined
							}
							signIn={
								user
									? signInText(
											state.user,
											chosenKey(state, keys) !== "",
											password !== "",
										)
									: undefined
							}
							identity={identity}
							onChange={patch}
						/>
					) : null}
					{/* Hardware shows its problem at the name field and in the fit panel: one message, not a second one below. */}
					{stepMessage && !(current === "hardware" && state.name) ? (
						<div className="err mt12" role="alert" data-wiz-error>
							<Icon name="alert-circle" size="sm" />
							{stepMessage}
						</div>
					) : null}
					{createError ? (
						<div data-wiz-error>
							<Banner
								kind="error"
								title="The machine was not created"
								action={
									<RetryButton
										loading={creating}
										// create() refuses while the box holds it back (it went away meanwhile): say why instead of doing nothing
										disabledReason={nextWhy}
										onClick={() => void create()}
									/>
								}
							>
								{createError}
								{nextWhy ? ` ${nextWhy}` : null}
							</Banner>
						</div>
					) : null}
				</div>
				<div className="dlg-f">
					<Button variant="ghost" asChild>
						<ListLink>Cancel</ListLink>
					</Button>
					{step > 0 ? (
						<Button onClick={() => setStep(step - 1)}>Back</Button>
					) : null}
					<Button
						variant="primary"
						loading={creating}
						disabledReason={nextWhy}
						onClick={next}
					>
						{last ? "Create machine" : "Next"}
					</Button>
				</div>
			</section>
		</>
	);
}
