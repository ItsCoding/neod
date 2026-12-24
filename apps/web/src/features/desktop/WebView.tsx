import { frameCheck, type ServiceApp } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { useGo } from "@/components/shell/nav";
import { Button } from "@/components/ui/button";
import { Empty } from "@/components/ui/empty";
import { useHiddenFor } from "@/features/activity/useVisible";
import { stackHref } from "@/features/docker/format";
import { stacksKey } from "@/features/docker/queries";
import { useStackIdsAtOpen } from "@/features/docker/useStacks";
import { jobDidNotSucceed, waitForJob } from "@/features/docker/wait-for-job";
import { servicesKey } from "@/features/services/queries";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { claimFrame, releaseFrame } from "./frames";
import { openServiceInTab, serviceUrl } from "./service-tab";
import {
	createReticketLimiter,
	FRAME_ALLOW,
	FRAME_REFERRER_POLICY,
	FRAME_SANDBOX,
	type FrameState,
	isAuthSignal,
	WATCHDOG_MS,
} from "./webview-model";

/**
 * The frame of an app a stack publishes (a noVNC client, a media player) is unloaded after this long in a background tab:
 * it keeps painting and talking there, and the browser slows the whole page down for it. A quick tab switch keeps it. VS Code,
 * the Browser's tabs and custom apps are not touched: reloading them loses the editor, the page and the form.
 */
export const HIDDEN_UNLOAD_MS = 30_000;

const messageOf = (error: unknown) =>
	errorText(error, "The app could not be opened.");

/** Routes whose framing was already probed in this page: the probe is a mutation, once per route is enough. */
const probed = new Set<string>();

/** After "Start stack": how often and how long the list is read again until the app's service is up. */
export const START_POLL_MS = 1500;
const START_POLLS = 10;

type StartPhase =
	| { phase: "idle" }
	| { phase: "starting" }
	/** "Try again" is reading the list. */
	| { phase: "checking" }
	/** "Try again" read the list: the stack still does not run. */
	| { phase: "still" }
	| { phase: "failed"; message: string };
const IDLE: StartPhase = { phase: "idle" };

/** The stack behind the route is known not to run (stopped, or the route's service is down in a partly running stack). */
const ownerIsDown = (service: ServiceApp) =>
	service.owner.kind === "stack" &&
	(service.ownerState === "stopped" || service.ownerState === "partial");

export type WebViewProps = {
	service: ServiceApp;
	/** Path, query and fragment to load; default `/`. */
	path?: string;
	/** Changing it reloads the frame with a fresh ticket. */
	reloadKey?: number;
	/** No frame while true (the window is minimized and the app asked to be unloaded). A hidden page unloads it on its own. */
	unloaded?: boolean;
	/** The panel's origin; the browser's by default (tests). */
	panelOrigin?: string;
	/** Hands the state to the chrome around the frame. */
	onState?: (state: FrameState) => void;
};

/**
 * A neo-routed app in a frame (spec 5.4 to 5.8): the one component of service windows and Browser tabs. It never frames
 * anything that is not a gateway name of the panel's own site, asks the server for a one-time ticket per load, believes
 * one postMessage (a dead grant) from the frame's own window and origin, reloads with a new ticket at most three times a
 * minute, and says in plain words when the address is not one neo frames, signed out, unreachable or not framed at all.
 */
export function WebView({
	service,
	path = "/",
	reloadKey = 0,
	unloaded: unloadedByCaller = false,
	panelOrigin,
	onState,
}: WebViewProps) {
	const pageAway = useHiddenFor(HIDDEN_UNLOAD_MS);
	const unloaded =
		unloadedByCaller || (service.owner.kind === "stack" && pageAway);
	const queryClient = useQueryClient();
	const go = useGo();
	const panel = panelOrigin ?? window.location.origin;
	const [state, setStateRaw] = useState<FrameState>({ kind: "opening" });
	const [src, setSrc] = useState<string | null>(null);
	const [nonce, setNonce] = useState(0);
	const [attempt, setAttempt] = useState(0);
	const iframeRef = useRef<HTMLIFrameElement | null>(null);
	const run = useRef(0);
	const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
		undefined,
	);
	const limiter = useRef(createReticketLimiter()).current;
	const onStateRef = useRef(onState);
	onStateRef.current = onState;

	const setState = useCallback((next: FrameState) => {
		setStateRaw(next);
		onStateRef.current?.(next);
	}, []);

	const check = frameCheck(service.origin, panel);
	const checkFailure = check.ok ? null : check.reason;
	const frameable = check.ok;
	const { routeId, auth, origin } = service;
	const ownerKind = service.owner.kind;
	// A stopped stack gets a note instead of a frame (and no ticket). `believedUp`: a fresh list said it runs now.
	// Both are about one route and the state the list had for it: another route (a Browser tab that moved to another app) or
	// another state from the live list starts fresh.
	const [believed, setBelieved] = useState<{
		routeId: string;
		ownerState: ServiceApp["ownerState"];
	} | null>(null);
	const [startRaw, setStartRaw] = useState<{
		routeId: string;
		phase: StartPhase;
	} | null>(null);
	const believedUp =
		believed?.routeId === routeId && believed.ownerState === service.ownerState;
	const starting = startRaw?.routeId === routeId ? startRaw.phase : IDLE;
	const alive = useRef(true);
	const routeNow = useRef(routeId);
	routeNow.current = routeId;
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);
	const ownerDown = !believedUp && ownerIsDown(service);
	// the stack the note is about: "Start stack" must not start one made again under its name meanwhile
	const shownStack = useStackIdsAtOpen(routeId, ownerDown);

	// Whether the app answers, for an app nobody asked yet: probe once, after the ticket is in hand (a probe of a dead
	// upstream takes seconds, and a mutation sent in the same tick would be batched with the ticket request and hold the
	// window up). The gateway frames every internal app (FA), so the window is never held back by the answer.
	const loadingOrReady = state.kind === "loading" || state.kind === "ready";
	useEffect(() => {
		if (!loadingOrReady || service.frame !== "unknown" || probed.has(routeId))
			return;
		probed.add(routeId);
		trpcClient.desktop.services.probe
			.mutate({ routeId })
			.then(() => queryClient.invalidateQueries({ queryKey: servicesKey }))
			.catch(() => probed.delete(routeId));
	}, [loadingOrReady, service.frame, routeId, queryClient]);

	const start = useCallback(async () => {
		const mine = ++run.current;
		setSrc(null);
		setState({ kind: "opening" });
		try {
			const url = await serviceUrl({ routeId, auth, origin, ownerKind }, path);
			if (mine !== run.current) return;
			setSrc(url);
			setNonce((n) => n + 1);
			setState({ kind: "loading" });
		} catch (error) {
			if (mine === run.current)
				setState({ kind: "error", message: messageOf(error) });
		}
	}, [routeId, auth, origin, ownerKind, path, setState]);

	// (Re)load whenever the app, the path, a reload or "try again" asks for it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey and attempt are the triggers
	useEffect(() => {
		clearTimeout(retryTimer.current);
		if (unloaded) {
			run.current++;
			setSrc(null);
			return;
		}
		if (ownerDown) {
			setSrc(null);
			setState({ kind: "stopped" });
			return;
		}
		if (checkFailure) {
			setSrc(null);
			setState({
				kind: "blocked",
				reason: checkFailure === "cross-site" ? "cross-site" : "unsafe",
			});
			return;
		}
		const key = Symbol(routeId);
		if (!claimFrame(key)) {
			setSrc(null);
			setState({ kind: "too-many" });
			return;
		}
		void start();
		return () => {
			run.current++;
			releaseFrame(key);
		};
	}, [
		unloaded,
		ownerDown,
		checkFailure,
		start,
		reloadKey,
		attempt,
		routeId,
		setState,
	]);

	// The watchdog: no `load` in time means this browser cannot reach the app (DNS of `*.<zone>`, routing).
	useEffect(() => {
		if (state.kind !== "loading") return;
		const timer = setTimeout(
			() => setState({ kind: "unreachable" }),
			WATCHDOG_MS,
		);
		return () => clearTimeout(timer);
	}, [state.kind, setState]);

	// The one message that is believed: the frame's own "my grant is dead" (spec 5.4 step 5).
	useEffect(() => {
		if (!frameable || auth !== "neo") return;
		const onMessage = (event: MessageEvent) => {
			if (!isAuthSignal(event, iframeRef.current?.contentWindow, origin))
				return;
			const next = limiter.next();
			if (!next.allowed) {
				run.current++;
				clearTimeout(retryTimer.current);
				setSrc(null);
				setState({ kind: "signin-failed" });
				return;
			}
			clearTimeout(retryTimer.current);
			retryTimer.current = setTimeout(() => void start(), next.delayMs);
		};
		window.addEventListener("message", onMessage);
		return () => {
			window.removeEventListener("message", onMessage);
			clearTimeout(retryTimer.current);
		};
	}, [frameable, auth, origin, limiter, start, setState]);

	/** Reads the list of apps again; true when it no longer says this app's stack is down (it must still list the route). */
	const recheck = useCallback(async (): Promise<boolean> => {
		try {
			await queryClient.refetchQueries({ queryKey: servicesKey });
		} catch {
			// the cached list below still answers
		}
		const fresh = queryClient
			.getQueryData<ServiceApp[]>(servicesKey)
			?.find((s) => s.routeId === routeId);
		return fresh !== undefined && !ownerIsDown(fresh);
	}, [queryClient, routeId]);

	const tryAgain = () => {
		limiter.reset();
		if (ownerDown) {
			// The stack may have been started elsewhere since the list was read.
			const mine = routeId;
			const mineState = service.ownerState;
			const live = () => alive.current && routeNow.current === mine;
			setStartRaw({ routeId: mine, phase: { phase: "checking" } });
			void recheck().then((up) => {
				if (!live()) return;
				if (up) {
					setStartRaw({ routeId: mine, phase: IDLE });
					setBelieved({ routeId: mine, ownerState: mineState });
				} else setStartRaw({ routeId: mine, phase: { phase: "still" } });
			});
			return;
		}
		setAttempt((n) => n + 1);
	};

	// "Start stack": the same call as the Docker page, so the access policy answers it (its refusal sentence is shown as is);
	// then the job is followed and the list is read until the app's service is up.
	const startStack = async () => {
		if (starting.phase === "starting" || starting.phase === "checking") return;
		const mine = routeId;
		const mineState = service.ownerState;
		const live = () => alive.current && routeNow.current === mine;
		const setStarting = (phase: StartPhase) =>
			setStartRaw({ routeId: mine, phase });
		setStarting({ phase: "starting" });
		try {
			const result = await trpcClient.stacks.action.mutate({
				name: service.owner.name,
				...shownStack.idOf(service.owner.name),
				action: "up",
				opId: crypto.randomUUID(),
			});
			const jobId = (result as { jobId?: string } | undefined)?.jobId;
			const job = jobId ? await waitForJob(jobId) : null;
			void queryClient.invalidateQueries({ queryKey: stacksKey });
			if (job && jobDidNotSucceed(job)) {
				if (live())
					setStarting({
						phase: "failed",
						message: job.message || "The stack did not start.",
					});
				return;
			}
			for (let i = 0; i < START_POLLS; i++) {
				if (!live()) return;
				if (await recheck()) {
					if (live()) {
						setStarting(IDLE);
						setBelieved({ routeId: mine, ownerState: mineState });
					}
					return;
				}
				await new Promise((resolve) => setTimeout(resolve, START_POLL_MS));
			}
			if (live())
				setStarting({
					phase: "failed",
					message: `${service.title} is still not running. Open the stack to see why.`,
				});
		} catch (error) {
			if (live()) setStarting({ phase: "failed", message: messageOf(error) });
		}
	};
	const openTab = () => void openServiceInTab(service, path).catch(() => {});
	const tabButton = (
		<Button icon="external-link" onClick={openTab}>
			Open in new tab
		</Button>
	);
	const again = (
		<Button variant="primary" icon="refresh" onClick={tryAgain}>
			Try again
		</Button>
	);

	let note: ReactNode = null;
	switch (state.kind) {
		case "blocked":
			note =
				state.reason === "cross-site" ? (
					<Empty
						icon="globe"
						title="Open neod at its own name to use apps in windows"
						text="Apps sign in with a cookie that only works when neod and the app share a domain (neo.<your zone>). This page was opened under another address, so the app opens in a browser tab instead."
						actions={tabButton}
					/>
				) : (
					<Empty
						icon="alert-triangle"
						title="neod will not frame this address"
						text="The address of this app does not look like one of neod's own names, so it is not put in a frame."
						actions={tabButton}
					/>
				);
			break;
		case "stopped": {
			const stack = service.owner.name;
			const busy = starting.phase === "starting";
			const checking = starting.phase === "checking";
			// as the rest of the UI names one of a stack's several apps (`serviceTitleOf`)
			const name =
				service.label === service.title
					? service.title
					: `${service.title} · ${service.label}`;
			const why =
				service.ownerState === "partial"
					? service.ownerService
						? `Its service ${service.ownerService} is not running.`
						: `Part of its stack ${stack} is not running.`
					: `Its stack ${stack} is stopped.`;
			note = (
				<Empty
					icon="power"
					title={`${name} is not running`}
					text={
						starting.phase === "failed"
							? starting.message
							: busy
								? `Starting ${stack}…`
								: starting.phase === "still"
									? `${why} Still not running.`
									: why
					}
					actions={
						<>
							<Button
								variant="primary"
								icon="play"
								loading={busy}
								onClick={() => void startStack()}
							>
								{busy ? "Starting…" : "Start stack"}
							</Button>
							<Button icon="layers" onClick={() => go(stackHref(stack))}>
								Open stack
							</Button>
							<Button
								icon="refresh"
								loading={checking}
								disabled={busy}
								onClick={tryAgain}
							>
								Try again
							</Button>
						</>
					}
				/>
			);
			break;
		}
		case "unreachable":
			note = (
				<Empty
					icon="network"
					title="This app did not answer from this network"
					text={
						// A stack the server does not know to run may simply be stopped; a machine or custom app has no such state.
						service.owner.kind !== "stack" || service.ownerState === "running"
							? `Your browser could not reach ${new URL(service.origin).host}. Apps in windows need the zone's names to resolve from where you are: on the home network, or over Tailscale. Over the published panel they will not.`
							: `Nothing answered at ${new URL(service.origin).host}. The app may be stopped or still starting, or this browser may not resolve the zone's names (they resolve on the home network or over Tailscale, not over the published panel).`
					}
					actions={
						<>
							{tabButton}
							{again}
						</>
					}
				/>
			);
			break;
		case "signin-failed":
			note = (
				<Empty
					icon="lock"
					title="neod could not sign you in to this app"
					text="The app kept refusing the sign-in neod gave it. Try again, or open it in a browser tab."
					actions={
						<>
							{tabButton}
							{again}
						</>
					}
				/>
			);
			break;
		case "error":
			note = (
				<Empty
					icon="alert-circle"
					title="This app could not be opened"
					text={state.message}
					actions={
						<>
							{/gateway/i.test(state.message) ? (
								<Button onClick={() => go("/settings/network")}>
									Network settings
								</Button>
							) : null}
							{again}
						</>
					}
				/>
			);
			break;
		case "too-many":
			note = (
				<Empty
					icon="layers"
					title="Too many apps are open"
					text="Close an app window or Browser tab to open this one."
					actions={again}
				/>
			);
			break;
		default:
			break;
	}

	const showFrame =
		src !== null &&
		(state.kind === "loading" ||
			state.kind === "ready" ||
			state.kind === "unreachable");
	return (
		<div className="wv" data-state={state.kind}>
			{showFrame ? (
				<iframe
					key={nonce}
					ref={iframeRef}
					className="wv-frame"
					title={service.title}
					src={src}
					sandbox={FRAME_SANDBOX}
					allow={FRAME_ALLOW}
					referrerPolicy={FRAME_REFERRER_POLICY}
					loading="eager"
					hidden={state.kind === "unreachable"}
					onLoad={() => setState({ kind: "ready" })}
				/>
			) : null}
			{state.kind === "opening" ? (
				<p className="wv-wait muted" role="status">
					Opening {service.title}…
				</p>
			) : null}
			{note ? <div className="wv-note">{note}</div> : null}
		</div>
	);
}
