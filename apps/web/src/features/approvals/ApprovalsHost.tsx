import {
	type AnsweredBy,
	BROWSER_NETWORK,
	type BrowserAnswer,
	type BrowserRequest,
	browserNetworkName,
	type Network,
	type RequestOutcome,
} from "@neo/shared";
import * as D from "@radix-ui/react-dialog";
import { useQueryClient } from "@tanstack/react-query";
import clsx from "clsx";
import {
	type FocusEvent,
	type FormEvent,
	type KeyboardEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { DialogShell } from "@/components/ui/dialog";
import { useAccess } from "@/features/access/useAccess";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { clearAsked, useAskedApproval } from "@/lib/approve-link";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { formatTime } from "@/lib/format";
import { useAnySheetOpen } from "@/lib/sheet-presence";
import { trpcClient } from "@/lib/trpc";
import {
	closedWords,
	isBusy,
	leftText,
	NOT_HERE,
	RAN_OUT,
	TOO_MANY,
	type Tone,
	type Words,
} from "./model";
import {
	approvalsKey,
	useApprovals,
	useClaimPush,
	useClosePushMessages,
} from "./useApprovals";
import "./approvals.css";

/**
 * The popup of an approved browser for one that waits: a card on the desktop that never takes the keyboard, on the phone a
 * sheet, or a bar while the owner is in the middle of something. Closed, it is found again under "needs attention".
 */

/** The buttons work only this long after what the popup shows changed, so a click or a tap already on its way misses them. */
export const ARM_MS = 600;
/** How often lines that come and go may hold the buttons. */
const HOLD_EVERY_MS = 3000;
const CLOSED_KEY = "neod.approvals.closed";
const CODE_LENGTH = 6;

type Facts = {
	browser: string;
	network: Network;
	address?: string;
	createdAt?: number;
	expiresAt?: number;
};
/** What only the waiting request says: the answer that ends it does not. */
type Seen = Pick<Facts, "address" | "createdAt">;

/** What the popup shows in place of the question. */
type Card =
	| {
			kind: "words";
			id: string;
			words: Words;
			facts?: Facts;
			/** "That was not me" is still offered. */
			notMe?: boolean;
			/** It was let in before this device answered. */
			letIn?: boolean;
			/** It was let in somewhere else: the list of browsers is offered. */
			known?: boolean;
	  }
	| { kind: "approved"; id: string; browser: string }
	| {
			kind: "refused";
			id: string;
			title: string;
			facts?: Facts;
			method: "password" | "passkey";
	  };

const readClosed = (): string[] => {
	try {
		const stored: unknown = JSON.parse(
			sessionStorage.getItem(CLOSED_KEY) ?? "[]",
		);
		return Array.isArray(stored) ? stored.filter((id) => !!id) : [];
	} catch {
		return [];
	}
};

const NOT_OFFERED: Words = {
	title: "Devices cannot approve this one",
	text: "Its network no longer takes approvals from devices.",
	tone: "warn",
};

const UNKNOWN: Words = {
	title: "Nothing was approved",
	text: "neod does not know this request.",
	tone: "warn",
};

/** The card for a browser that has been answered without this device. */
const cardOf = (
	id: string,
	answer: {
		browser: string;
		network: Network;
		outcome: RequestOutcome;
		answeredBy: AnsweredBy | null;
	},
	/** Where from and when it asked, where this page saw it wait or the list says it. */
	seen?: Seen,
): Card => ({
	kind: "words",
	id,
	words: closedWords(answer),
	facts: { ...seen, browser: answer.browser, network: answer.network },
	notMe: answer.outcome === "expired",
	known: answer.outcome === "approved",
});

/** What became of a browser this device knows only by its link: from the list, where this network shows it. */
async function lookUp(id: string): Promise<Card> {
	const ranOut: Card = { kind: "words", id, words: RAN_OUT, notMe: true };
	try {
		const line = (await trpcClient.approvals.history.query()).find(
			(l) => l.id === id,
		);
		if (!line) return ranOut;
		const facts = {
			browser: line.browser,
			network: line.network,
			address: line.address,
			createdAt: line.createdAt,
		};
		if (line.outcome === "waiting")
			return { kind: "words", id, words: NOT_OFFERED, facts, notMe: true };
		if (line.outcome === "expired" || line.outcome === "unused")
			return { ...ranOut, facts, notMe: line.outcome === "expired" };
		return cardOf(id, { ...line, outcome: line.outcome }, facts);
	} catch {
		// the list follows the Settings row, which this network may not show
		return ranOut;
	}
}

export function ApprovalsHost({ phone }: { phone: boolean }) {
	const view = useApprovals();
	useClaimPush();
	useClosePushMessages(view);
	const queryClient = useQueryClient();
	const asked = useAskedApproval();
	const access = useAccess();
	const retry = useRetryAfterConfirm();
	const go = useGo();
	const sheetOpen = useAnySheetOpen();

	const [closed, setClosed] = useState(readClosed);
	const [card, setCard] = useState<Card | null>(null);
	const [picked, setPicked] = useState<string>();
	const [code, setCode] = useState("");
	const [error, setError] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [form, setForm] = useState<"sheet" | "bar">("sheet");
	const [byOwner, setByOwner] = useState(0);
	const [now, setNow] = useState(() => Date.now());
	/** The browsers the popup has on screen; one that leaves without this device doing it was answered somewhere else. */
	const shown = useRef<string[]>([]);
	/** The ones this device is answering: their going is no news. */
	const mine = useRef(new Set<string>());
	/** Each browser seen waiting, for what the answer that ends it does not say. */
	const seenWaiting = useRef(new Map<string, Seen>());

	const requests = view?.requests ?? [];
	// Closing hides what was there; a browser that starts to wait later brings the popup back, with all that wait.
	const list = requests.some((r) => !closed.includes(r.id)) ? requests : [];
	const selected = list.find((r) => r.id === picked) ?? list[0];
	const open = card !== null || list.length > 0;

	useEffect(() => {
		try {
			sessionStorage.setItem(CLOSED_KEY, JSON.stringify(closed));
		} catch {
			// private mode: closed stays closed until the page is left
		}
	}, [closed]);

	useEffect(() => {
		if (!view) return;
		for (const { id, address, createdAt } of view.requests)
			seenWaiting.current.set(id, { address, createdAt });
		const waiting = new Set(view.requests.map((r) => r.id));
		const gone = view.answered.find(
			(a: BrowserAnswer) =>
				shown.current.includes(a.id) &&
				!waiting.has(a.id) &&
				!mine.current.has(a.id),
		);
		// one of several that was not picked just leaves the list
		if (gone && (gone.id === picked || view.requests.length === 0)) {
			setError(undefined);
			const seen = seenWaiting.current.get(gone.id);
			setCard((current) => current ?? cardOf(gone.id, gone, seen));
		}
	}, [view, picked]);

	const onScreen = card || (phone && form === "bar") ? [] : list;
	const onScreenIds = onScreen.map((r) => r.id).join(" ");
	const selectedId = selected?.id;
	useEffect(() => {
		shown.current = onScreenIds ? onScreenIds.split(" ") : [];
	}, [onScreenIds]);
	// the first of the list stays picked when another joins it
	useEffect(() => {
		if (selectedId) setPicked(selectedId);
	}, [selectedId]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a code typed for one browser is not kept for another
	useEffect(() => {
		setCode("");
		setError(undefined);
	}, [selectedId]);

	/** Opens the popup for one browser, because the owner asked: a tapped message, a line of "needs attention". */
	const openRequest = useCallback(
		async (id: string) => {
			setClosed((ids) => ids.filter((x) => x !== id));
			mine.current.delete(id);
			setForm("sheet");
			setByOwner((n) => n + 1);
			// read again: a page in the background holds no live list
			const fresh = await trpcClient.approvals.waiting
				.query()
				.catch(() => null);
			if (!fresh) return;
			queryClient.setQueryData(approvalsKey, fresh);
			if (fresh.requests.some((r) => r.id === id)) {
				setCard(null);
				setPicked(id);
				return;
			}
			const answer = fresh.answered.find((a) => a.id === id);
			setCard(
				answer
					? cardOf(id, answer, seenWaiting.current.get(id))
					: await lookUp(id),
			);
		},
		[queryClient],
	);
	const ready = view !== undefined;
	useEffect(() => {
		if (!asked || !ready) return;
		clearAsked();
		void openRequest(asked.id);
	}, [asked, ready, openRequest]);

	// A sheet would cover what the owner is doing: decided when the popup appears, so it never changes under a finger.
	const wasOpen = useRef(false);
	useLayoutEffect(() => {
		if (open && !wasOpen.current)
			setForm(
				byOwner === 0 &&
					card === null &&
					isBusy(document, { path: window.location.pathname, sheetOpen })
					? "bar"
					: "sheet",
			);
		if (!open) setByOwner(0);
		wasOpen.current = open;
	}, [open, byOwner, card, sheetOpen]);

	useEffect(() => {
		if (!open) return;
		setNow(Date.now());
		const tick = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(tick);
	}, [open]);

	// What is asked about: the card, or the request shown. Others that come and go change neither.
	const armKey = card ? `${card.kind} ${card.id}` : (selectedId ?? "");
	const [armedKey, setArmedKey] = useState<string>();
	useEffect(() => {
		setArmedKey(undefined);
		if (!armKey) return;
		const timer = setTimeout(() => setArmedKey(armKey), ARM_MS);
		return () => clearTimeout(timer);
	}, [armKey]);
	const armed = armedKey === armKey;

	// "That was not me" waits the same moment, but a further change does not start the moment again: somebody who keeps
	// replacing what is shown cannot keep the owner from refusing.
	const [canRefuse, setCanRefuse] = useState(false);
	const refuseTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const stopRefuseTimer = useCallback(() => {
		clearTimeout(refuseTimer.current);
		refuseTimer.current = undefined;
	}, []);
	useEffect(() => {
		if (!armKey) {
			stopRefuseTimer();
			setCanRefuse(false);
			return;
		}
		if (refuseTimer.current !== undefined) return;
		setCanRefuse(false);
		refuseTimer.current = setTimeout(() => {
			refuseTimer.current = undefined;
			setCanRefuse(true);
		}, ARM_MS);
	}, [armKey, stopRefuseTimer]);
	useEffect(() => stopRefuseTimer, [stopRefuseTimer]);

	// A line that comes or goes moves what is below it, and can bring one button to where the other was: both wait the same
	// moment, before the next paint. Once in HOLD_EVERY_MS at most, so that coming and going cannot keep them off.
	const lines = card ? "" : list.map((r) => r.id).join(" ");
	const [moved, setMoved] = useState(false);
	const linesBefore = useRef(lines);
	const heldLately = useRef<ReturnType<typeof setTimeout>>(undefined);
	useLayoutEffect(() => {
		const before = linesBefore.current;
		linesBefore.current = lines;
		if (!before || !lines || before === lines) return;
		if (heldLately.current !== undefined) return;
		heldLately.current = setTimeout(() => {
			heldLately.current = undefined;
		}, HOLD_EVERY_MS);
		setMoved(true);
	}, [lines]);
	useEffect(() => {
		if (!moved) return;
		const timer = setTimeout(() => setMoved(false), ARM_MS);
		return () => clearTimeout(timer);
	}, [moved]);
	useEffect(() => () => clearTimeout(heldLately.current), []);

	const dismiss = () => {
		setError(undefined);
		if (card) return setCard(null);
		setClosed((ids) => [...ids, ...list.map((r) => r.id)]);
	};
	const leaveTo = (href: string) => {
		setCard(null);
		setClosed((ids) => [...ids, ...list.map((r) => r.id)]);
		go(href);
	};

	const approve = async (request: BrowserRequest, typed: string) => {
		setBusy(true);
		setError(undefined);
		mine.current.add(request.id);
		const { id } = request;
		try {
			const result = await retry(
				() => trpcClient.approvals.approve.mutate({ id, code: typed }),
				{ summary: [`Approve ${request.browser} at ${request.address}`] },
			);
			if (result.outcome === "approved")
				setCard({ kind: "approved", id, browser: request.browser });
			else if (result.outcome === "wrong-code") {
				setCode("");
				if (result.triesLeft > 0) {
					mine.current.delete(id);
					setError(
						`That is not the code. ${result.triesLeft} ${result.triesLeft === 1 ? "try" : "tries"} left.`,
					);
				} else
					setCard({
						kind: "words",
						id,
						words: TOO_MANY,
						facts: request,
						notMe: true,
					});
			} else if (result.outcome === "closed")
				setCard(cardOf(id, { ...request, ...result, outcome: result.state }));
			else
				setCard({
					kind: "words",
					id,
					words: NOT_OFFERED,
					facts: request,
					notMe: true,
				});
		} catch (cause) {
			mine.current.delete(id);
			if (!isConfirmCancelled(cause)) setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	const refuse = async (id: string, facts: Facts | undefined) => {
		setBusy(true);
		setError(undefined);
		mine.current.add(id);
		try {
			const result = await trpcClient.approvals.refuse.mutate({ id });
			if (result.outcome === "refused")
				setCard({
					kind: "refused",
					id,
					title: "Refused",
					facts,
					method: result.method,
				});
			else if (result.state === "approved")
				setCard({
					kind: "words",
					id,
					words: {
						title: "Already approved",
						text: `${facts?.browser ?? "That browser"} was approved before you answered. If that was not you, remove it under Devices, then change your password.`,
						tone: "bad",
					},
					facts,
					letIn: true,
				});
			else if (result.state === "refused")
				setCard(
					facts
						? cardOf(id, {
								...facts,
								outcome: "refused",
								answeredBy: result.answeredBy,
							})
						: null,
				);
			// no such request: nothing says that anybody knows the password
			else if (result.method === null)
				setCard({ kind: "words", id, words: UNKNOWN });
			// ran out, or the code was wrong too often: not you still means somebody has the key
			else
				setCard({
					kind: "refused",
					id,
					title: "Nothing was approved",
					facts,
					method: result.method,
				});
		} catch (cause) {
			mine.current.delete(id);
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	};

	const settings = access?.levels?.settings;
	const canChange = settings === undefined || settings === "full";
	const content = contentOf({
		card,
		list,
		selected,
		view,
		now,
		armed: armed && !moved,
		canRefuse: canRefuse && !moved,
		busy,
		code,
		error,
		canChange,
		setCode,
		setPicked,
		approve,
		refuse,
		dismiss,
		leaveTo,
	});
	const announce = card
		? card.kind === "approved"
			? "Browser approved."
			: card.kind === "refused"
				? `${card.title}.`
				: `${card.words.title}. ${card.words.text}`
		: list.length > 1
			? `${list.length} browsers are waiting.`
			: selected
				? `A new browser is waiting: ${selected.browser}, ${BROWSER_NETWORK[selected.network]}.`
				: "";

	return (
		<>
			<p className="sr-only" role="status" data-testid="approvals-live">
				{announce}
			</p>
			{!content ? null : !phone ? (
				<DesktopCard {...content} byOwner={byOwner} onClose={dismiss} />
			) : form === "bar" && !card && selected ? (
				createPortal(
					<section className="ap-bar" aria-label="A new browser is waiting">
						<span className="dlg-icon">
							<Icon name="monitor" />
						</span>
						<div className="ap-bar-text">
							<b>{content.title}</b>
							<small>
								{list.length > 1
									? "Tap to answer"
									: `${selected.browser}, ${leftText(selected.expiresAt, now)} left`}
							</small>
						</div>
						<Button variant="primary" onClick={() => setForm("sheet")}>
							Open
						</Button>
					</section>,
					document.body,
				)
			) : (
				<PhoneSheet {...content} onClose={dismiss} />
			)}
		</>
	);
}

type Content = {
	title: string;
	icon: IconName;
	tone?: Tone;
	/** Whether the header has a close button: a result has its own. */
	closable: boolean;
	body: ReactNode;
};

function Head({
	title,
	icon,
	tone,
	closable,
	onClose,
	heading,
}: Omit<Content, "body"> & {
	onClose: () => void;
	heading: (title: string) => ReactNode;
}) {
	return (
		<div className="ap-head">
			<span
				className={clsx("dlg-icon", tone && `ap-${tone}`)}
				aria-hidden="true"
			>
				<Icon name={icon} />
			</span>
			{heading(title)}
			{closable ? (
				<button
					type="button"
					className="icon-btn ap-x"
					aria-label="Close for now"
					title="Close for now"
					onClick={onClose}
				>
					<Icon name="x" />
				</button>
			) : null}
		</div>
	);
}

/** Top right, over the windows. It appears without taking the focus; only an ask of the owner moves it there. */
function DesktopCard({
	body,
	byOwner,
	...head
}: Content & { byOwner: number; onClose: () => void }) {
	const titleId = useId();
	const title = useRef<HTMLHeadingElement>(null);
	const section = useRef<HTMLElement>(null);
	const returnTo = useRef<HTMLElement | null>(null);
	useEffect(() => {
		if (byOwner > 0) title.current?.focus();
	}, [byOwner]);
	// closing gives the focus back to where it came from
	useLayoutEffect(
		() => () => {
			const back = returnTo.current;
			if (
				section.current?.contains(document.activeElement) &&
				back?.isConnected
			)
				back.focus();
		},
		[],
	);
	const onFocus = (event: FocusEvent<HTMLElement>) => {
		const from = event.relatedTarget;
		if (from instanceof HTMLElement && !event.currentTarget.contains(from))
			returnTo.current = from;
	};
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key !== "Escape") return;
		event.preventDefault();
		event.stopPropagation();
		head.onClose();
	};
	return createPortal(
		<section
			ref={section}
			className="ap-card"
			role="dialog"
			aria-modal="false"
			aria-labelledby={titleId}
			onFocus={onFocus}
			onKeyDown={onKeyDown}
		>
			<Head
				{...head}
				heading={(text) => (
					<h2 id={titleId} ref={title} tabIndex={-1}>
						{text}
					</h2>
				)}
			/>
			{body}
		</section>,
		document.body,
	);
}

function PhoneSheet({ body, ...head }: Content & { onClose: () => void }) {
	return (
		<DialogShell
			open
			// closed by its own buttons: a tap beside it, or on the confirmation above it, leaves it
			persistent
			scrimClassName="dlg-scrim"
			contentProps={{
				className: "dlg ap-sheet",
				"data-size": "sm",
				"data-phone": "sheet",
				"aria-describedby": undefined,
			}}
			// never a field: that would open the keyboard
			initialFocus={(content) => content.querySelector<HTMLElement>("h2")}
		>
			<div className="dlg-grab" />
			<Head
				{...head}
				heading={(text) => (
					<D.Title asChild>
						<h2 tabIndex={-1}>{text}</h2>
					</D.Title>
				)}
			/>
			{body}
		</DialogShell>
	);
}

/** `now` for a browser that still waits: what is over counts no time down. */
function FactList({ facts, now }: { facts: Facts; now?: number }) {
	return (
		<dl className="kv ap-facts">
			<dt>Browser</dt>
			<dd>{facts.browser}</dd>
			<dt>Network</dt>
			<dd>{browserNetworkName(facts.network)}</dd>
			{facts.address === undefined ? null : (
				<>
					<dt>Address</dt>
					<dd className="mono">{facts.address}</dd>
				</>
			)}
			{facts.createdAt === undefined ? null : (
				<>
					<dt>Time</dt>
					<dd>
						{formatTime(facts.createdAt)}
						{facts.expiresAt === undefined || now === undefined
							? ""
							: `, ${leftText(facts.expiresAt, now)} left`}
					</dd>
				</>
			)}
		</dl>
	);
}

/** One field drawn as two groups of three boxes. */
function CodeBoxes({
	id,
	value,
	bad,
	onChange,
}: {
	id: string;
	value: string;
	bad: boolean;
	onChange: (value: string) => void;
}) {
	return (
		<div className={clsx("ap-code", bad && "is-bad")}>
			<div className="ap-cells" aria-hidden="true">
				{[0, 1, 2, 3, 4, 5].map((n) => (
					<span key={n} className={clsx(n === value.length && "is-on")}>
						{value[n] ?? ""}
					</span>
				))}
			</div>
			<input
				id={id}
				autoComplete="off"
				autoCapitalize="characters"
				spellCheck={false}
				aria-invalid={bad || undefined}
				value={value}
				// the page shows the code in two groups: a space or a dash typed between them is dropped
				onChange={(event) =>
					onChange(
						event.target.value.replace(/[^a-z0-9]/gi, "").slice(0, CODE_LENGTH),
					)
				}
			/>
		</div>
	);
}

function contentOf(p: {
	card: Card | null;
	list: BrowserRequest[];
	selected: BrowserRequest | undefined;
	view: { canApprove: boolean; here: Network } | undefined;
	now: number;
	armed: boolean;
	canRefuse: boolean;
	busy: boolean;
	code: string;
	error: string | undefined;
	canChange: boolean;
	setCode: (code: string) => void;
	setPicked: (id: string) => void;
	approve: (request: BrowserRequest, code: string) => Promise<void>;
	refuse: (id: string, facts: Facts | undefined) => Promise<void>;
	dismiss: () => void;
	leaveTo: (href: string) => void;
}): Content | null {
	const { card, selected, view, now } = p;
	const off = !p.armed || p.busy;
	const notYet = !p.canRefuse || p.busy;
	const problem = p.error ? (
		<p role="alert" className="ap-err">
			{p.error}
		</p>
	) : null;

	if (card?.kind === "approved")
		return {
			title: "Browser approved",
			icon: "check",
			tone: "ok",
			closable: false,
			body: (
				<div className="ap-body">
					<p>{card.browser} is signed in now. You can remove it any time.</p>
					<Button variant="primary" block onClick={p.dismiss}>
						Done
					</Button>
					<Button block onClick={() => p.leaveTo("/settings/sign-in#devices")}>
						See known browsers
					</Button>
				</div>
			),
		};

	if (card?.kind === "refused") {
		const passkey = card.method === "passkey";
		const remedy = passkey
			? "Somebody signed in with your passkey."
			: "Somebody knows your password.";
		return {
			title: card.title,
			icon: "shield",
			tone: "bad",
			closable: false,
			body: (
				<div className="ap-body">
					{card.facts ? <FactList facts={card.facts} /> : null}
					{p.canChange ? (
						<>
							<p>
								{remedy}{" "}
								{passkey
									? "Remove it now."
									: "Change it now. That also stops them asking again."}
							</p>
							<Button
								variant="primary"
								block
								onClick={() =>
									p.leaveTo(
										`/settings/sign-in#${passkey ? "passkeys" : "change-password"}`,
									)
								}
							>
								{passkey ? "Remove passkey" : "Change password"}
							</Button>
							<Button variant="ghost" block onClick={p.dismiss}>
								Do it later
							</Button>
						</>
					) : (
						<>
							<p>
								{remedy} {passkey ? "Remove it" : "Change it"} on your home
								network: Settings, Sign-in security.
							</p>
							<Button block onClick={p.dismiss}>
								Close
							</Button>
						</>
					)}
				</div>
			),
		};
	}

	if (card?.kind === "words") {
		const { words } = card;
		return {
			title: words.title,
			icon:
				words.tone === "ok"
					? "check"
					: words.tone === "bad"
						? "shield"
						: "clock",
			tone: words.tone,
			closable: false,
			body: (
				<div className="ap-body">
					{card.facts ? <FactList facts={card.facts} /> : null}
					<p>{words.text}</p>
					{problem}
					{card.letIn ? (
						<>
							<Button
								variant="primary"
								block
								onClick={() => p.leaveTo("/settings/sign-in#devices")}
							>
								See known browsers
							</Button>
							{p.canChange ? (
								<Button
									block
									onClick={() => p.leaveTo("/settings/sign-in#change-password")}
								>
									Change password
								</Button>
							) : null}
						</>
					) : null}
					{card.known ? (
						<Button
							block
							onClick={() => p.leaveTo("/settings/sign-in#devices")}
						>
							See known browsers
						</Button>
					) : null}
					<Button block onClick={p.dismiss}>
						Close
					</Button>
					{card.notMe ? (
						<Button
							variant="danger"
							block
							disabled={notYet}
							onClick={() => void p.refuse(card.id, card.facts)}
						>
							That was not me
						</Button>
					) : null}
				</div>
			),
		};
	}

	if (!selected || !view) return null;
	const several = p.list.length > 1;
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (off || p.code.length < CODE_LENGTH) return;
		void p.approve(selected, p.code);
	};
	const notMe = (
		<Button
			variant="danger"
			block
			disabled={notYet}
			onClick={() => void p.refuse(selected.id, selected)}
		>
			That was not me
		</Button>
	);
	return {
		title: several
			? `${p.list.length} browsers are waiting`
			: "A new browser is waiting",
		icon: "monitor",
		closable: true,
		body: (
			<form className="ap-body" onSubmit={submit}>
				{several ? (
					<fieldset className="ap-picks">
						<legend className="sr-only">Which browser</legend>
						{p.list.map((r) => (
							<label key={r.id} className="ap-pick">
								<input
									type="radio"
									name="approval-request"
									checked={r.id === selected.id}
									onChange={() => p.setPicked(r.id)}
								/>
								<span className="ap-pick-text">
									<b>{r.browser}</b>
									<small>
										{browserNetworkName(r.network)}, {r.address},{" "}
										{formatTime(r.createdAt)}, {leftText(r.expiresAt, now)} left
									</small>
								</span>
							</label>
						))}
					</fieldset>
				) : (
					<FactList facts={selected} now={now} />
				)}
				{view.canApprove ? (
					<>
						<div>
							<label className="ap-label" htmlFor="approval-code">
								{several
									? "Code on the one you picked"
									: "Code on the new browser"}
							</label>
							<CodeBoxes
								id="approval-code"
								value={p.code}
								bad={p.error !== undefined}
								onChange={p.setCode}
							/>
						</div>
						{problem}
						<p className="ap-hint">
							Type it only if you can see that screen yourself.
						</p>
						<Button
							type="submit"
							variant="primary"
							block
							disabled={off || p.code.length < CODE_LENGTH}
						>
							Approve browser
						</Button>
						{notMe}
					</>
				) : (
					<>
						<Banner kind="info" title="Only refusing works here">
							{NOT_HERE(view.here)}
						</Banner>
						{problem}
						{notMe}
						<Button block onClick={p.dismiss}>
							Close for now
						</Button>
					</>
				)}
			</form>
		),
	};
}
