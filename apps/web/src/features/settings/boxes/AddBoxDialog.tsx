import {
	BOX_COLORS,
	type BoxAddStartResult,
	type BoxAdoptionState,
	BoxName,
	type BoxView,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { BoxChip } from "@/components/BoxChip";
import { Icon, type IconName } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/fields";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { copyText } from "@/lib/hooks";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { countdown, minutesLeft } from "./labels";
import { boxesKey } from "./queries";

const POLL_MS = 2000;
const COLOR_NAMES: Record<(typeof BOX_COLORS)[number], string> = {
	blue: "Blue",
	green: "Green",
	amber: "Amber",
	red: "Red",
	violet: "Violet",
	teal: "Teal",
	pink: "Pink",
	gray: "Gray",
};
const STEPS = ["Name and colour", "Run the command", "Connected"] as const;

type Color = (typeof BOX_COLORS)[number];

/** What the dialog shows, from what the server says about the adoption (before the command exists: the name step). */
type Phase =
	"name" | "waiting" | "calling" | "done" | "expired" | { failed: string };

function phaseOf(state: BoxAdoptionState | undefined): Phase {
	if (state === undefined || state === "waiting") return "waiting";
	if (state === "installing" || state === "connecting") return "calling";
	if (state === "done" || state === "expired") return state;
	return state;
}

/** Selects the text of an element, so that the owner can copy it by hand. */
function selectContents(element: HTMLElement | null): void {
	if (!element) return;
	const selection = window.getSelection();
	if (!selection) return;
	const range = document.createRange();
	range.selectNodeContents(element);
	selection.removeAllRanges();
	selection.addRange(range);
}

function Steps({ at }: { at: 1 | 2 | 3 }) {
	return (
		<div className="bx-steps3">
			<div className="dlg-steps">
				{STEPS.map((label, i) => (
					<Fragment key={label}>
						{i > 0 ? <i className={`bar${i < at ? " is-done" : ""}`} /> : null}
						<span
							className={`st${i + 1 === at ? " is-active" : ""}${i + 1 < at ? " is-done" : ""}`}
							aria-current={i + 1 === at ? "step" : undefined}
						>
							<b>{i + 1 < at ? <Icon name="check" size="xs" /> : i + 1}</b>
							<span>{label}</span>
						</span>
					</Fragment>
				))}
			</div>
		</div>
	);
}

function Todo({
	kind,
	icon,
	title,
	sub,
}: {
	kind: "ok" | "run" | "wait";
	icon: IconName;
	title: string;
	sub?: string;
}) {
	return (
		<li className={`is-${kind}`}>
			<Icon name={icon} spin={kind === "run"} />
			<span>
				{title}
				{sub ? <small>{sub}</small> : null}
			</span>
		</li>
	);
}

/**
 * Adds a box in three steps: its name and colour, the one command to run on the new computer (with the time left), and the
 * connection. Asking for the command is critical (the password is confirmed first). Closing the dialog while the box is still
 * waiting for the command ends the offer; once the box has called in, closing leaves the adoption alone and the box shows up in
 * the list when it is done.
 */
export function AddBoxDialog({
	boxes,
	onClose,
}: {
	boxes: readonly BoxView[];
	onClose: () => void;
}) {
	const retryAfterConfirm = useRetryAfterConfirm();
	const queryClient = useQueryClient();
	const toast = useToast();
	const commandRef = useRef<HTMLElement>(null);
	const [name, setName] = useState("box-2");
	const [color, setColor] = useState<Color>("green");
	const [started, setStarted] = useState<BoxAddStartResult>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const [now, setNow] = useState(() => Date.now());

	const state = useQuery({
		queryKey: ["boxes", "adoption", started?.id],
		queryFn: (): Promise<BoxAdoptionState> =>
			trpcClient.boxes.addState.query({ id: started?.id as string }),
		enabled: started !== undefined,
		// stops by itself once the adoption has an end
		refetchInterval: (query) => {
			const data = query.state.data;
			return data === "done" || data === "expired" || typeof data === "object"
				? false
				: POLL_MS;
		},
		retry: 2,
	});
	const phase: Phase = started
		? state.isError
			? { failed: errorText(state.error) }
			: phaseOf(state.data)
		: "name";
	const waiting = phase === "waiting";
	// A new command has a fresh clock: the countdown only runs while the box is waiting for it.
	useEffect(() => {
		if (!waiting) return;
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [waiting]);
	useEffect(() => {
		if (phase === "done")
			void queryClient.invalidateQueries({ queryKey: boxesKey });
	}, [phase, queryClient]);

	const nameTaken = boxes.some(
		(b) => b.name.toLowerCase() === name.trim().toLowerCase(),
	);
	const parsed = BoxName.safeParse(name);
	const nameError = !name.trim()
		? "Give the box a name."
		: !parsed.success
			? parsed.error.issues[0]?.message
			: nameTaken
				? "That name is already in use."
				: undefined;

	async function makeCommand() {
		if (nameError) return;
		setBusy(true);
		setError(undefined);
		try {
			// an old offer of this dialog (expired, failed) is let go first; it may be gone already
			if (started) {
				await trpcClient.boxes.addCancel
					.mutate({ id: started.id })
					.catch(() => {});
			}
			const result = await retryAfterConfirm(() =>
				trpcClient.boxes.addStart.mutate({ name: name.trim(), color }),
			);
			setStarted(result);
			setNow(Date.now());
		} catch (cause) {
			setError(errorText(cause));
		} finally {
			setBusy(false);
		}
	}

	async function cancelOffer() {
		if (
			started &&
			(waiting || phase === "expired" || typeof phase === "object")
		)
			await trpcClient.boxes.addCancel
				.mutate({ id: started.id })
				.catch(() => {});
	}

	async function leave() {
		await cancelOffer();
		onClose();
	}

	const added = started ? boxes.find((b) => b.id === started.id) : undefined;
	const shown = name.trim() || "the new box";

	let title = "Add a box";
	let icon: IconName = "box";
	if (phase === "waiting" || phase === "expired")
		title = `Run this on ${shown}`;
	if (phase === "waiting") icon = "terminal";
	if (phase === "calling") title = `${shown} is calling in`;
	if (phase === "done") title = `${shown} is connected`;
	if (typeof phase === "object") title = `${shown} could not be added`;
	if (phase === "done") icon = "check-circle";
	if (phase === "expired" || typeof phase === "object") icon = "x-circle";

	let body: ReactNode;
	let footer: ReactNode;
	if (phase === "name") {
		body = (
			<>
				<Steps at={1} />
				<Field
					label="Name"
					htmlFor="bx-name"
					help="Letters, numbers and dashes. This is the name you will see in lists and menus."
					error={error ? undefined : name.length > 0 ? nameError : undefined}
				>
					<Input
						id="bx-name"
						mono
						invalid={Boolean(name.length > 0 && nameError && !error)}
						data-autofocus
						value={name}
						autoComplete="off"
						spellCheck={false}
						onChange={(event) => setName(event.target.value)}
					/>
				</Field>
				<div className="field mt16">
					<span className="label" id="bx-col-l">
						Colour
					</span>
					<div className="bx-sw" role="radiogroup" aria-labelledby="bx-col-l">
						{BOX_COLORS.map((c) => (
							<label key={c} data-c={c} title={COLOR_NAMES[c]}>
								<input
									type="radio"
									name="bx-color"
									value={c}
									aria-label={COLOR_NAMES[c]}
									checked={color === c}
									onChange={() => setColor(c)}
								/>
								<Icon name="check" size="sm" />
							</label>
						))}
					</div>
					<p className="help">The colour marks this box on every list.</p>
				</div>
				<div className="field mt16">
					<span className="label">How it will look</span>
					<div>
						<BoxChip name={name.trim() || "box-2"} color={color} large />
					</div>
				</div>
				{error ? (
					<div className="mt16">
						<Banner kind="error" title="Could not start">
							{error}
						</Banner>
					</div>
				) : null}
			</>
		);
		footer = (
			<>
				<Button onClick={onClose}>Cancel</Button>
				<Button
					variant="primary"
					loading={busy}
					disabledReason={nameError}
					onClick={() => void makeCommand()}
				>
					Next
				</Button>
			</>
		);
	} else if (phase === "waiting") {
		const command = started?.command ?? "";
		const left = started ? countdown(started.expiresAt, now) : "";
		const minutes = started ? minutesLeft(started.expiresAt, now) : 0;
		body = (
			<>
				<Steps at={2} />
				<p className="t2">
					Run this one line on the new computer. It sets the box up and lets
					this panel in. The line holds a one-time code: keep it to yourself.
				</p>
				<ol className="bx-ol">
					<li>
						Open a terminal on the new computer: at its own screen, or over SSH.
					</li>
					<li>Paste the line below and press Enter.</li>
					<li>Come back here. This page notices when the box calls in.</li>
				</ol>
				<div className="bx-cmd">
					<code data-testid="bx-command" ref={commandRef}>
						{command}
					</code>
					<Button
						size="sm"
						icon="copy"
						onClick={() => {
							void copyText(command).then((copied) => {
								if (copied) {
									toast("Copied. Paste it on the new computer.", {
										kind: "success",
									});
									return;
								}
								// No clipboard for the page (plain http): select the line, so that copying it by hand is one key.
								selectContents(commandRef.current);
								toast(
									"Could not copy. The line is selected: copy it with Ctrl+C.",
									{
										kind: "warn",
									},
								);
							});
						}}
					>
						Copy
					</Button>
				</div>
				<p className="help" style={{ margin: "8px 0 14px" }}>
					The code in the line works once and runs out in {minutes}{" "}
					{minutes === 1 ? "minute" : "minutes"}.
				</p>
				<div className="bx-wait" role="status">
					<Icon name="loader" spin />
					<span className="grow">Waiting for {shown} to call in…</span>
					<span className="t12 dim">
						Runs out in <span className="mono">{left}</span>
					</span>
				</div>
			</>
		);
		footer = <Button onClick={() => void leave()}>Cancel</Button>;
	} else if (phase === "calling") {
		body = (
			<>
				<Steps at={2} />
				<p className="t2" style={{ marginBottom: 14 }}>
					Something answered with your code. This takes a minute or two.
				</p>
				<ul className="bx-todo" role="status">
					<Todo
						kind="ok"
						icon="check-circle"
						title="The code is right"
						sub="Used once, now it is useless"
					/>
					<Todo
						kind="run"
						icon="loader"
						title={`Setting up and checking that this is really ${shown}`}
						sub="The code proves its key, so you do not compare anything by hand"
					/>
					<Todo
						kind="wait"
						icon="circle"
						title="Reading its hardware and version"
					/>
					<Todo kind="wait" icon="circle" title="Saving it as a box" />
				</ul>
			</>
		);
		footer = (
			<>
				<span className="grow-l">
					You can close this. {shown} shows up in the list when it is done.
				</span>
				<Button onClick={onClose}>Close</Button>
			</>
		);
	} else if (phase === "done") {
		body = (
			<>
				<Steps at={3} />
				<Banner
					kind="success"
					title={`Done. ${shown} is part of this panel now.`}
				>
					It shows up with its own colour in every list.
				</Banner>
				<dl className="bx-summary">
					<div>
						<dt>Name</dt>
						<dd>
							<BoxChip
								name={added?.name ?? shown}
								color={added?.color ?? color}
							/>
						</dd>
					</div>
					<div>
						<dt>Address</dt>
						<dd className="mono">{added?.address || "—"}</dd>
					</div>
					<div>
						<dt>Version</dt>
						<dd className="mono">
							{added?.release ? `neod ${added.release}` : "—"}
						</dd>
					</div>
					<div>
						<dt>Link</dt>
						<dd>{added?.link === "online" ? "Online" : "Connecting"}</dd>
					</div>
				</dl>
			</>
		);
		footer = (
			<Button variant="primary" onClick={onClose}>
				Done
			</Button>
		);
	} else {
		const failure = typeof phase === "object" ? phase.failed : undefined;
		body = (
			<>
				<Steps at={2} />
				{failure === undefined ? (
					<Banner kind="error" title="The code ran out">
						It works once and for a short time, and nothing called in before
						then. Nothing was changed on {shown}. Make a new command and run
						that one.
					</Banner>
				) : (
					<Banner kind="error" title="What went wrong">
						{failure}
					</Banner>
				)}
				{error ? (
					<div className="mt16">
						<Banner kind="error" title="Could not start">
							{error}
						</Banner>
					</div>
				) : null}
			</>
		);
		footer = (
			<>
				<Button onClick={() => void leave()}>Cancel</Button>
				<Button
					variant="primary"
					icon="refresh"
					loading={busy}
					onClick={() => void makeCommand()}
				>
					Make a new command
				</Button>
			</>
		);
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (open || busy) return;
				void leave();
			}}
			title={title}
			icon={icon}
			size="md"
			footer={footer}
		>
			{body}
		</Dialog>
	);
}
