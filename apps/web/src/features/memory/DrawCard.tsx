import {
	AssistantModel,
	type MemoryDrawSettings,
	NEEDS_RETENTION,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Select, Switch } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/components/ui/toast";
import { MODELS, modelLabel, OPUS_NOTE } from "@/features/assistant/autonomy";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import {
	calendarDay,
	calendarWords,
	formatDate,
	formatTime,
} from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { BannerLink, nextMonth } from "./draw-state";
import type { DrawStatus } from "./facts-api";
import { ago, olderCost } from "./facts-model";
import { plural } from "./model";
import { memoryKeys, useDrawStatus, useEstimate, useProjects } from "./queries";
import { visible } from "./safe-text";

// "Draw facts": off until the owner switches it on, and the switch says first that cleaned conversations go to Anthropic.

const LIMITS = [5, 10, 20, 50];
const SWITCH_LABEL = "Draw facts from conversations";

const usd = (amount: number) => `$${amount.toFixed(2)}`;

/** Before it goes on: what will happen, and what it costs at most. */
function SwitchOnDialog({
	limit,
	onSwitch,
	onClose,
}: {
	limit: number;
	onSwitch: () => void;
	onClose: () => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title="Switch on Draw facts?"
			icon="info"
			size="sm"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button variant="primary" onClick={onSwitch}>
						Switch on
					</Button>
				</>
			}
		>
			<p className="mm-p">
				From now on neod sends finished conversations to Anthropic, without the
				secrets it recognises, to pick out facts. You pay with your Assistant
				key, at most {usd(limit)} a month.
			</p>
			<p className="mm-p">
				This includes folders you already answered Yes. neod may ask you to sign
				in again.
			</p>
		</Dialog>
	);
}

const Notice = () => (
	<div className="mf-notice">
		<p>
			<b>
				neod sends a conversation to Anthropic, the company behind Claude, to
				pick out short facts.
			</b>{" "}
			It uses your Assistant key and you pay for it.
		</p>
		<p>
			Taken out before: known forms of keys, tokens, passwords and private keys,
			once on your computer and again on neod. Never sent: .env files, key files
			and the content of files that were only read. Long command output and long
			file changes are cut short. This finds much, not everything.
		</p>
		<p>
			What Anthropic receives it keeps under its own rules. Deleting in neod
			does not delete it there.
		</p>
		<p>
			Only conversations that end after you switch this on. Older ones only if
			you press the button below.
		</p>
	</div>
);

function Problem({ status }: { status: DrawStatus }) {
	const banner: ReactNode =
		status.state === "no-key" ? (
			<Banner kind="warn" title="No key for the Assistant">
				neod can’t draw facts without it. “Only facts” folders send nothing;
				what is on your computers stays there.
				<BannerLink href="/assistant/settings">
					Add a key in Assistant settings
				</BannerLink>
			</Banner>
		) : status.state === "limit" ? (
			<Banner
				kind="warn"
				title={`This month’s limit of ${usd(status.settings.limitUsd)} is used up`}
			>
				Drawing goes on on {formatDate(nextMonth(Date.now()))}, or now if you
				raise the limit. “Only facts” folders keep their text on the computer
				until then.
			</Banner>
		) : status.state === "failing" ? (
			<Banner
				kind="warn"
				title={
					status.failingSince
						? `neod can’t reach Anthropic since ${formatTime(status.failingSince)}`
						: "neod can’t reach Anthropic"
				}
			>
				It tries again by itself. Text of “Only facts” sessions that already
				arrived is deleted after 24 hours.
			</Banner>
		) : null;
	return banner ? <div className="mm-gap">{banner}</div> : null;
}

type OlderProject = DrawStatus["older"][number];

function OlderRow({
	older,
	name,
	disabled,
	onDraw,
}: {
	older: OlderProject;
	name: string;
	disabled: boolean;
	onDraw: () => void;
}) {
	const cost = useEstimate(older.project);
	return (
		<div className="lrow mm-answer">
			<div className="name-2">
				<b>
					<bdi>{name}</bdi>
				</b>
				<span className="mm-wrap">
					{plural(older.sessions, "older session")}
					{cost ? ` · ${olderCost(cost.estimatedUsd, cost.atMostUsd)}` : null}
				</span>
			</div>
			{older.queued ? (
				<Badge kind="info">Drawing: {older.queued} waiting</Badge>
			) : (
				<Button size="sm" disabled={disabled} onClick={onDraw}>
					Draw…
				</Button>
			)}
		</div>
	);
}

/** Number and cost before anything goes. */
function OlderDialog({
	older,
	name,
	left,
	onDraw,
	onClose,
}: {
	older: OlderProject;
	name: string;
	/** What the month's limit still allows. */
	left: number;
	onDraw: () => void;
	onClose: () => void;
}) {
	const cost = useEstimate(older.project);
	return (
		<Dialog
			open
			onOpenChange={(next) => !next && onClose()}
			title={`Draw facts from older sessions of ${name}?`}
			size="sm"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button variant="primary" onClick={onDraw}>
						Draw {plural(older.sessions, "session")}
					</Button>
				</>
			}
		>
			<p className="mm-p">
				<b className="mf-b">
					{plural(older.sessions, "session")}
					{cost ? `, ${olderCost(cost.estimatedUsd, cost.atMostUsd)}` : null}
				</b>
				{cost ? " (estimate)." : "."}
			</p>
			<p className="mm-p">They go to Anthropic in the same way as new ones.</p>
			{cost && cost.atMostUsd > left ? (
				<p className="mm-p">
					About {usd(left)} are left this month. What does not fit is drawn from{" "}
					{formatDate(nextMonth(Date.now()))}.
				</p>
			) : null}
		</Dialog>
	);
}

function Older({
	status,
	disabled,
	onDraw,
}: {
	status: DrawStatus;
	disabled: boolean;
	onDraw: (project: string) => void;
}) {
	const projects = useProjects().data ?? [];
	const older = (status.older ?? []).filter((o) => o.sessions > 0);
	if (older.length === 0) return null;
	const name = (id: string) =>
		visible(projects.find((p) => p.id === id)?.name ?? "A project");
	return (
		<div className="mf-older">
			<h3>Older conversations</h3>
			<p className="mm-p">
				{status.since
					? `From before ${formatDate(status.since)}, when you switched this on.`
					: "From before you switched this on."}{" "}
				Costs are estimates.
			</p>
			<div className="list">
				{older.map((o) => (
					<OlderRow
						key={o.project}
						older={o}
						name={name(o.project)}
						disabled={disabled}
						onDraw={() => onDraw(o.project)}
					/>
				))}
			</div>
		</div>
	);
}

export function DrawCard() {
	const status = useDrawStatus().data;
	const projects = useProjects().data ?? [];
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const [open, setOpen] = useState<
		{ type: "on" } | { type: "older"; project: string }
	>();
	const [busy, setBusy] = useState(false);
	if (!status) return null;

	const { settings, state } = status;
	const dead = state === "no-key";
	const on = settings.on && !dead;
	const run = async (action: () => Promise<void>) => {
		setBusy(true);
		try {
			await action();
		} catch (cause) {
			if (!isConfirmCancelled(cause))
				toast(errorText(cause), { kind: "error" });
		} finally {
			setBusy(false);
			void queryClient.invalidateQueries({ queryKey: memoryKeys.draw });
		}
	};
	const save = (patch: Partial<MemoryDrawSettings>, said = "Saved") =>
		run(async () => {
			const next = await retryAfterConfirm(() =>
				trpcClient.memory.draw.set.mutate({ ...settings, ...patch }),
			);
			queryClient.setQueryData(memoryKeys.draw, next);
			toast(said, {
				kind: "success",
				...(patch.on === true
					? { sub: "Only conversations that end from now on." }
					: patch.on === false
						? { sub: "Nothing more goes to Anthropic for facts." }
						: {}),
			});
		});

	const limits = LIMITS.includes(settings.limitUsd)
		? LIMITS
		: [...LIMITS, settings.limitUsd].sort((a, b) => a - b);
	const spent = status.monthMicros / 1_000_000;
	const month = calendarWords(calendarDay(Date.now()), { month: "long" });
	const older =
		open?.type === "older"
			? status.older?.find((o) => o.project === open.project)
			: undefined;
	const left = Math.max(0, settings.limitUsd - spent);
	const olderName = older
		? visible(projects.find((p) => p.id === older.project)?.name ?? "a project")
		: "";

	return (
		<section className="card" aria-label="Draw facts">
			<div className="card-h">
				<h2 className="card-title">Draw facts</h2>
			</div>
			<div className="card-b">
				<Problem status={status} />
				<div className="mm-set">
					<p className="mm-p">
						<b className="mf-b">{SWITCH_LABEL}</b>
						<br />
						{on
							? status.since
								? `On since ${formatDate(status.since)}.`
								: "On."
							: "Off."}
					</p>
					<Switch
						aria-label={SWITCH_LABEL}
						checked={on}
						disabled={dead || busy}
						onChange={() => {
							if (on) void save({ on: false }, "Draw facts is off");
							else setOpen({ type: "on" });
						}}
					/>
				</div>
				<Notice />
				<div className="mm-set mt16">
					<p className="mm-p">Model</p>
					<span className="mm-select mf-select">
						<Select
							aria-label="Model"
							disabled={dead || busy}
							value={settings.model}
							onChange={(event) =>
								void save({
									model: AssistantModel.parse(event.target.value),
								})
							}
							options={MODELS.map((m) => ({
								value: m.id,
								label: `Claude ${modelLabel(m.id)}`,
							}))}
						/>
					</span>
				</div>
				{state === "retention" ? (
					<div className="mt12">
						<Banner kind="warn" title="Nothing is drawn with Opus 5.6">
							{NEEDS_RETENTION}
						</Banner>
					</div>
				) : settings.model === "claude-opus-5-6" ? (
					<p className="mm-p">{OPUS_NOTE}</p>
				) : null}
				<div className="mm-set mt12">
					<p className="mm-p">Monthly limit for drawing facts</p>
					<span className="mm-select mf-select">
						<Select
							aria-label="Monthly limit"
							disabled={dead || busy}
							value={String(settings.limitUsd)}
							onChange={(event) =>
								void save({ limitUsd: Number(event.target.value) })
							}
							options={limits.map((limit) => ({
								value: String(limit),
								label: usd(limit),
							}))}
						/>
					</span>
				</div>
				{on ? (
					<>
						<div className="mf-month">
							<div className="progress-l">
								<span>
									Used in {month} <Badge kind="outline">Estimate</Badge>
								</span>
								<b>
									about {usd(spent)} of {usd(settings.limitUsd)}
								</b>
							</div>
							<Progress
								ariaLabel={`Used in ${month}`}
								value={spent}
								max={Math.max(settings.limitUsd, 0.01)}
								kind={state === "limit" ? "warn" : undefined}
							/>
							<p className="t12 dim mt8">
								Worked out from the amount of text sent. Your Anthropic account
								shows the exact cost.
							</p>
						</div>
						<dl className="kv mt16">
							<dt>Waiting</dt>
							<dd>
								{status.waiting === 0
									? "Nothing"
									: status.waiting === 1 && state === "ready"
										? "1 session, drawn 20 quiet minutes after its last message"
										: plural(status.waiting, "session")}
							</dd>
							<dt>Last drawn</dt>
							<dd>
								{status.lastAt === null
									? "Never"
									: ago(status.lastAt, Date.now())}
							</dd>
							{status.setAside ? (
								<>
									<dt>Could not be drawn</dt>
									<dd>
										{plural(status.setAside, "session")}, set aside after 4
										tries.{" "}
										<Button
											size="sm"
											disabled={busy}
											onClick={() =>
												void run(async () => {
													await trpcClient.memory.draw.retry.mutate();
													toast("Trying again", { kind: "success" });
												})
											}
										>
											Try again
										</Button>
									</dd>
								</>
							) : null}
							<dt>Deleted without facts</dt>
							<dd>
								{status.lost
									? `${plural(status.lost, "session")} of an “Only facts” folder waited longer than 24 hours`
									: "None"}
							</dd>
						</dl>
					</>
				) : null}
				<div className="mm-set mf-chats">
					<p className="mm-p">
						<b className="mf-b">Also from Assistant chats</b>
						<br />
						Those chats already go to Anthropic. Only your messages and the
						answers are read, not tool results or attachments.
					</p>
					<Switch
						aria-label="Also from Assistant chats"
						checked={on && settings.chats}
						disabled={!on || busy}
						onChange={() => void save({ chats: !settings.chats })}
					/>
				</div>
				{on ? (
					<Older
						status={status}
						disabled={state !== "ready" || busy}
						onDraw={(project) => setOpen({ type: "older", project })}
					/>
				) : null}
			</div>

			{open?.type === "on" ? (
				<SwitchOnDialog
					limit={settings.limitUsd}
					onClose={() => setOpen(undefined)}
					onSwitch={() => {
						setOpen(undefined);
						void save({ on: true }, "Draw facts is on");
					}}
				/>
			) : null}
			{older ? (
				<OlderDialog
					older={older}
					name={olderName}
					left={left}
					onClose={() => setOpen(undefined)}
					onDraw={() => {
						setOpen(undefined);
						void run(async () => {
							await trpcClient.memory.draw.older.mutate({
								project: older.project,
							});
							toast("Drawing in the background", {
								kind: "success",
								sub: "New sessions come first.",
							});
						});
					}}
				/>
			) : null}
		</section>
	);
}
