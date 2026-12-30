import type {
	BoxId,
	HostPowerAction,
	PowerAck,
	PowerImpact,
	PowerJob,
	PowerNote,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Checkbox, Field, Input } from "@/components/ui/fields";
import { useViewLevel } from "@/features/access/FullAccessOnly";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { useAptStatus } from "../updates/queries";
import { follow } from "./following";
import { PowerRunView } from "./PowerRunView";
import {
	impactKey,
	powerStatusKey,
	useImpact,
	usePowerStatus,
} from "./queries";
import "./power.css";

export const NEEDS_FULL = "Needs full access to Settings.";

const TONE = { info: "info", warn: "warn", danger: "error" } as const;

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const listed = (jobs: PowerJob[]) =>
	jobs
		.map(({ text, percent }) =>
			percent === null ? text : `${text} (${Math.round(percent)} %)`,
		)
		.join(", ");

/** What stops, a line for each thing that is there. */
function whatStops(impact: PowerImpact, own: boolean): string[] {
	const { machines, containers, terminals, stopFirst, cut } = impact;
	const lines = [
		machines.count === 0
			? "No machine is running."
			: `${count(machines.count, "machine")} ${machines.count === 1 ? "is" : "are"} shut down first${machines.names ? `: ${machines.names.join(", ")}` : ""}. After 3 minutes whatever is still on is switched off.`,
		containers === null
			? "It is not known how many containers run."
			: containers === 0
				? "No container is running."
				: `${count(containers, "container")} ${containers === 1 ? "stops" : "stop"}.`,
	];
	if (stopFirst.length > 0)
		lines.push(
			`Ended cleanly first: ${listed(stopFirst)}. What is scheduled, such as a backup, runs again at its next time; start anything else again yourself.`,
		);
	if (cut.length > 0) lines.push(`Also ends: ${listed(cut)}.`);
	if (terminals)
		lines.push(
			`${count(terminals, "open terminal")} ${terminals === 1 ? "ends" : "end"}.`,
		);
	lines.push(
		own
			? "Everyone who uses an app or a machine of this server loses it until it is back."
			: `Everyone who uses an app or a machine of ${impact.name} loses it until it is back. This server and what runs on it stay on.`,
	);
	return lines;
}

const Notes = ({ notes }: { notes: PowerNote[] }) =>
	notes.map((note) => (
		<Banner key={note.text} kind={TONE[note.tone]} title={note.title}>
			{note.text}
		</Banner>
	));

/**
 * Asks before a computer is restarted or switched off: where the owner is and what that means, what stops, what comes back, and what is
 * in the way. The name is typed and the password asked for. Afterwards it shows the run, which goes on without this page.
 */
export function PowerDialog({
	box,
	name,
	action,
	onClose,
}: {
	box: BoxId;
	name: string;
	action: HostPowerAction;
	onClose: () => void;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const viewOnly = useViewLevel("settings");
	const typedId = useId();
	const [runId, setRunId] = useState<string>();
	const [typed, setTyped] = useState("");
	const [acks, setAcks] = useState<PowerAck[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	// the password prompt stands above the pages: it goes when this dialog goes, or what it names could no longer be seen
	const asking = useRef<AbortController>(undefined);
	useEffect(() => () => asking.current?.abort(), []);
	const query = useImpact(box, action, {
		enabled: runId === undefined,
		live: true,
	});
	const status = usePowerStatus({ enabled: runId !== undefined });
	const reboot = action === "reboot";
	const own = box === "local";
	const updates = useFeatures()?.includes("updates") === true;
	const hold = useAptStatus({ enabled: own && reboot && updates }).data
		?.kernelHold;
	const impact = query.data;
	const run =
		runId !== undefined && status.data?.run?.id === runId
			? status.data.run
			: undefined;

	if (run) {
		// the cover of the whole page takes over; it goes away again when the server stays on
		if (own && run.state === "running" && run.phase === "host") return null;
		const going = run.state === "running";
		return (
			<Dialog
				open
				onOpenChange={(open) => !open && onClose()}
				title={reboot ? `Restart of ${name}` : `Switch-off of ${name}`}
				icon={reboot ? "restart" : "power"}
				size="md"
				footer={<Button onClick={onClose}>Close</Button>}
			>
				<div className="stack-16">
					<PowerRunView run={run} />
					{going ? (
						<p className="dim t12">
							It goes on when you close this. Settings › Power & services shows
							how far it is.
						</p>
					) : null}
				</div>
			</Dialog>
		);
	}

	const same = impact?.name.trim().toLowerCase() === typed.trim().toLowerCase();
	const ticked = impact?.needs.every((need) => acks.includes(need.ack));
	const blocked = (impact?.blockers.length ?? 0) > 0;
	const why = viewOnly
		? NEEDS_FULL
		: !impact
			? "It is still being looked at what this would stop."
			: blocked
				? "Something is in the way: see above."
				: !ticked
					? "Tick the boxes above first."
					: !same
						? `Type ${impact.name} first.`
						: undefined;

	async function start() {
		if (!impact) return;
		setBusy(true);
		setError(undefined);
		const asked = new AbortController();
		asking.current = asked;
		try {
			const started = await retryAfterConfirm(
				() =>
					trpcClient.ops.power.start.mutate({
						box,
						action,
						confirmName: typed,
						// only what was asked: a tick for something that is no longer said does not count
						acks: acks.filter((ack) => impact.needs.some((n) => n.ack === ack)),
					}),
				{
					summary: [`${reboot ? "Restart" : "Shut down"} ${impact.name}`],
					signal: asked.signal,
				},
			);
			follow(started);
			queryClient.setQueryData(powerStatusKey, {
				expected: status.data?.expected ?? [],
				run: started,
			});
			setRunId(started.id);
		} catch (cause) {
			if (!isConfirmCancelled(cause)) setError(errorText(cause));
			// what is said above may be out of date
			void queryClient.invalidateQueries({ queryKey: impactKey(box, action) });
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && !busy && onClose()}
			closeDisabled={busy}
			title={
				!reboot
					? `Shut down ${name}?`
					: hold?.why === "incomplete"
						? `Restart although kernel ${hold.newest} would not start?`
						: `Restart ${name}?`
			}
			icon={reboot ? "restart" : "power"}
			tone="bad"
			size="md"
			footer={
				<>
					<Button onClick={onClose} disabled={busy}>
						Cancel
					</Button>
					<Button
						variant="danger"
						solid
						icon={reboot ? "restart" : "power"}
						loading={busy}
						disabledReason={busy ? undefined : why}
						onClick={() => void start()}
					>
						{reboot ? "Restart" : "Shut down"}
					</Button>
				</>
			}
		>
			{query.isPending ? (
				<Skeleton lines={5} />
			) : !impact ? (
				<Banner
					kind="error"
					title="It could not be looked at what this would stop"
					action={
						<Button size="sm" onClick={() => void query.refetch()}>
							Try again
						</Button>
					}
				>
					{errorText(query.error)}
				</Banner>
			) : (
				<form
					className="stack-16 pw-ask"
					onSubmit={(event) => {
						event.preventDefault();
						if (!why && !busy) void start();
					}}
				>
					{/* one with a title must not be read past: the server sends it first */}
					<Notes notes={impact.notes.filter((note) => note.title)} />
					{impact.assumed ? (
						<p className="pw-assumed">{impact.assumed}</p>
					) : null}
					<Notes notes={impact.notes.filter((note) => !note.title)} />
					{blocked ? (
						<Banner
							kind="error"
							title={
								reboot
									? "It cannot be restarted now"
									: "It cannot be switched off now"
							}
						>
							{impact.blockers.map(({ text, href }) => (
								<span className="pw-blocker" key={text}>
									{text}
									{href ? (
										<>
											{" "}
											<NavLink href={href} onFollow={onClose}>
												Open
											</NavLink>
										</>
									) : null}
								</span>
							))}
						</Banner>
					) : null}
					<section>
						<h3>What stops</h3>
						<ul className="pw-list">
							{whatStops(impact, own).map((line) => (
								<li key={line}>{line}</li>
							))}
						</ul>
					</section>
					<section>
						<h3>What comes back</h3>
						<ul className="pw-list">
							<li>
								{reboot ? "" : "When it is switched on again: "}
								{reboot ? "Machines" : "machines"} and apps that are set to
								start with {own ? "the server" : name} come back by themselves.
								The others stay off.
							</li>
						</ul>
					</section>
					{impact.needs.length > 0 ? (
						<div className="pw-needs">
							{impact.needs.map(({ ack, text }) => (
								<Checkbox
									key={ack}
									label={text}
									checked={acks.includes(ack)}
									onChange={(event) =>
										setAcks(
											event.target.checked
												? [...acks, ack]
												: acks.filter((a) => a !== ack),
										)
									}
								/>
							))}
						</div>
					) : null}
					<Field
						label={`Type ${impact.name} to confirm`}
						htmlFor={typedId}
						help="Your password or passkey is asked for next."
					>
						<Input
							id={typedId}
							value={typed}
							autoCapitalize="none"
							autoComplete="off"
							onChange={(event) => setTyped(event.target.value)}
						/>
					</Field>
					{error ? (
						<Banner
							kind="error"
							title={
								reboot ? "It was not restarted" : "It was not switched off"
							}
						>
							{error}
						</Banner>
					) : null}
				</form>
			)}
		</Dialog>
	);
}
