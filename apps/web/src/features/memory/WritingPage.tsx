import { MemoryPageSettings, type MemoryWritingStatus } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/empty";
import { Checkbox, Select, Switch } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/components/ui/toast";
import { formatMicros, formatUsd } from "@/features/assistant/money";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { formatClock } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { BannerLink } from "./draw-state";
import { MemoryFrame } from "./MemoryFrame";
import { useSection } from "./pages/queries";
import { memoryKeys } from "./queries";
import { Group } from "./SettingsGroup";
import {
	limitUsed,
	RUN_NOW,
	running,
	runSaid,
	runWhen,
	writingProblems,
} from "./writing-model";
import {
	useRuns,
	useWritingSettings,
	useWritingStatus,
	writingKeys,
} from "./writing-queries";

// "Page writing": off until the owner switches it on, and before it is on the screen says what goes to Anthropic. Nothing
// is sent until that is confirmed.

const SWITCH_LABEL = "Write pages at night";
const MINE_LABEL = "Also check my own paragraphs";
const TIMES = ["01:00", "02:00", "03:00", "04:00", "05:00"];
const LIMITS = [2, 5, 10, 20];
const MODELS = [
	{ value: "claude-sonnet-5-5", label: "Claude Sonnet" },
	{ value: "claude-haiku-5-5", label: "Claude Haiku (cheaper)" },
];

/** What goes to Anthropic, asked before anything does. `mineOnly`: page writing is on, and only the tick is new. */
function SendDialog({
	limitUsd,
	mineOnly,
	mine,
	busy,
	onClose,
	onConfirm,
}: {
	limitUsd: number;
	mineOnly: boolean;
	mine: boolean;
	busy: boolean;
	onClose: () => void;
	onConfirm: (checkMine: boolean) => void;
}) {
	const [tick, setTick] = useState(mine);
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title={
				mineOnly ? "Also send your own paragraphs?" : "Write pages at night?"
			}
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						loading={busy}
						onClick={() => onConfirm(mineOnly || tick)}
					>
						{mineOnly ? "Send them too" : "Switch on"}
					</Button>
				</>
			}
		>
			<div className="stack-12">
				{mineOnly ? (
					<p>
						neod will also send your own sentences and headings on the Memory
						pages of a project to Anthropic, with that project’s new facts, to
						ask where they disagree. It never changes them.
					</p>
				) : (
					<>
						<p>neod sends to Anthropic, with your Assistant’s key:</p>
						<ul className="mm-sent">
							<li>
								the facts of your projects: what each says, its kind, its day
								and whether you confirmed it
							</li>
							<li>
								what neod wrote on the pages, what you took off them, and the
								titles of the pages
							</li>
							<li>your “Rules for writing”</li>
						</ul>
						<Checkbox
							checked={tick}
							onChange={(event) => setTick(event.target.checked)}
							label="Also my own sentences and headings on Memory pages"
							desc="To ask where they disagree with a fact. neod never changes them."
						/>
					</>
				)}
				<p className="dim">
					No conversation is sent. Keys and passwords are taken out first.
					Anthropic keeps a request up to 29 days; neod deletes it as soon as it
					has the answer. Up to {formatUsd(limitUsd)} a month.
				</p>
			</div>
		</Dialog>
	);
}

function Cost({
	status,
	limitUsd,
	disabled,
	onLimit,
}: {
	status: MemoryWritingStatus;
	limitUsd: number;
	disabled: boolean;
	onLimit: (usd: number) => void;
}) {
	const limits = LIMITS.includes(limitUsd)
		? LIMITS
		: [...LIMITS, limitUsd].sort((a, b) => a - b);
	const used = `${formatMicros(status.spentMicros)} of ${formatMicros(status.limitMicros)}`;
	return (
		<Group title="Cost">
			<div className="mm-set">
				<p className="mm-p">
					Monthly limit for pages only. neod stops writing when it is reached.
				</p>
				<span className="mm-select">
					<Select
						aria-label="Monthly limit for pages"
						disabled={disabled}
						value={String(limitUsd)}
						onChange={(event) => onLimit(Number(event.target.value))}
						options={limits.map((usd) => ({
							value: String(usd),
							label: formatMicros(usd * 1_000_000),
						}))}
					/>
				</span>
			</div>
			<div className="progress-l mt16">
				<span>Used this month</span>
				<b>{used}</b>
			</div>
			<Progress
				ariaLabel={`Used this month: ${used}`}
				value={status.spentMicros}
				max={Math.max(status.limitMicros, 1)}
				kind={limitUsed(status) ? "warn" : undefined}
			/>
			<p className="t12 dim mt8">
				Last month: {formatMicros(status.lastMonthMicros)}. Counted from
				Anthropic’s own numbers.
			</p>
		</Group>
	);
}

function LastRun({
	status,
	on,
	busy,
	onRun,
}: {
	status: MemoryWritingStatus;
	on: boolean;
	busy: boolean;
	onRun: () => void;
}) {
	const [open, setOpen] = useState(false);
	const runs = useRuns(open);
	const last = status.last;
	return (
		<Group title="Last writing">
			<div className="mm-set">
				<p className="mm-p">
					{last ? (
						<>
							{runWhen(last)}
							<br />
							{runSaid(last)} Cost {formatMicros(last.costMicros)}.
						</>
					) : (
						"Nothing has been written yet."
					)}
				</p>
				<Button
					size="sm"
					disabled={
						!on || !status.keyed || !status.available || running(status)
					}
					loading={busy}
					onClick={onRun}
				>
					Write now
				</Button>
			</div>
			<div className="row mt12">
				<Button
					size="sm"
					variant="ghost"
					aria-expanded={open}
					onClick={() => setOpen(!open)}
				>
					{open ? "Close the log" : "Open the log"}
				</Button>
			</div>
			{open ? (
				runs.data ? (
					runs.data.length === 0 ? (
						<p className="dim">The log is empty.</p>
					) : (
						<ul className="mm-log">
							{runs.data.map((run) => (
								<li key={run.id}>
									<b>{runWhen(run)}</b>
									<span>{runSaid(run)}</span>
									<span className="dim t11">
										{formatMicros(run.costMicros)}
									</span>
								</li>
							))}
						</ul>
					)
				) : runs.error ? (
					<Banner kind="error">{errorText(runs.error)}</Banner>
				) : (
					<Skeleton />
				)
			) : null}
		</Group>
	);
}

function Writing({
	settings,
	status,
}: {
	settings: MemoryPageSettings;
	status: MemoryWritingStatus;
}) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const rules = useSection(true).data?.rules;
	const [asking, setAsking] = useState<"on" | "mine" | null>(null);
	// the question has no button that opened it, so the keyboard is put back by hand
	const opener = useRef<HTMLElement | null>(null);
	const ask = (what: "on" | "mine") => {
		opener.current = document.activeElement as HTMLElement | null;
		setAsking(what);
	};
	const closeQuestion = () => {
		setAsking(null);
		setTimeout(() => opener.current?.focus(), 0);
	};
	const [busy, setBusy] = useState(false);
	const times = TIMES.includes(settings.at)
		? TIMES
		: [...TIMES, settings.at].sort();

	const run = async (what: () => Promise<unknown>) => {
		setBusy(true);
		try {
			await what();
		} catch (cause) {
			if (!isConfirmCancelled(cause))
				toast(errorText(cause), { kind: "error" });
		} finally {
			setBusy(false);
			void queryClient.invalidateQueries({ queryKey: memoryKeys.all });
		}
	};
	const save = (patch: Partial<MemoryPageSettings>, said = "Saved") =>
		run(async () => {
			const next = await retryAfterConfirm(() =>
				trpcClient.memory.writing.set.mutate({ ...settings, ...patch }),
			);
			queryClient.setQueryData(writingKeys.settings, next);
			if (asking) closeQuestion();
			toast(said, { kind: "success" });
		});
	const writeNow = () =>
		run(async () => {
			const { result } = await trpcClient.memory.writing.runNow.mutate();
			toast(RUN_NOW[result]);
		});
	const cantSwitchOn = !settings.on && !status.available;

	return (
		<div className="stack-16">
			{writingProblems(status, settings.on).map((problem) => (
				<Banner key={problem.title} kind={problem.kind} title={problem.title}>
					{problem.text}
					{problem.key ? (
						<BannerLink href="/assistant/settings">
							Add a key in Assistant settings
						</BannerLink>
					) : null}
				</Banner>
			))}
			<Group title={SWITCH_LABEL}>
				<div className="mm-set">
					<p className="mm-p">
						Uses the Assistant’s key. neod sends the night’s work in one go, at
						half the usual price.
					</p>
					<Switch
						aria-label={SWITCH_LABEL}
						checked={settings.on}
						disabled={busy || cantSwitchOn}
						onChange={() => {
							if (settings.on) void save({ on: false }, "Page writing is off");
							else ask("on");
						}}
					/>
				</div>
				{settings.on ? (
					<div className="mm-set mt16">
						<p className="mm-p">
							<b className="mf-b">{MINE_LABEL}</b>
							<br />
							neod sends your own sentences on Memory pages with the facts and
							asks where they disagree. It never changes them.
						</p>
						<Switch
							aria-label={MINE_LABEL}
							checked={settings.checkMine}
							disabled={busy}
							onChange={() => {
								if (settings.checkMine) void save({ checkMine: false });
								else ask("mine");
							}}
						/>
					</div>
				) : null}
			</Group>
			<Group title="When">
				<div className="mm-set">
					<p className="mm-p">
						Start at this time. Results can take a few hours, at most a day.
					</p>
					<span className="mm-select">
						<Select
							aria-label="Start time"
							disabled={busy}
							value={settings.at}
							onChange={(event) => void save({ at: event.target.value })}
							options={times.map((at) => ({
								value: at,
								label: formatClock(at),
							}))}
						/>
					</span>
				</div>
			</Group>
			<Cost
				status={status}
				limitUsd={settings.limitUsd}
				disabled={busy}
				onLimit={(limitUsd) => void save({ limitUsd })}
			/>
			<Group title="Model">
				<div className="mm-set">
					<p className="mm-p">Which Claude model writes the pages.</p>
					<span className="mm-select mf-select">
						<Select
							aria-label="Model"
							disabled={busy}
							value={settings.model}
							onChange={(event) =>
								void save({
									model: MemoryPageSettings.shape.model.parse(
										event.target.value,
									),
								})
							}
							options={MODELS}
						/>
					</span>
				</div>
			</Group>
			<LastRun
				status={status}
				on={settings.on}
				busy={busy}
				onRun={() => void writeNow()}
			/>
			{rules ? (
				<p className="mm-p">
					neod follows your <a href={`/notes/${rules}`}>Rules for writing</a>, a
					note in Notes.
				</p>
			) : null}
			{asking ? (
				<SendDialog
					limitUsd={settings.limitUsd}
					mineOnly={asking === "mine"}
					mine={settings.checkMine}
					busy={busy}
					onClose={closeQuestion}
					onConfirm={(checkMine) =>
						void save(
							{ on: true, checkMine },
							asking === "on" ? "Page writing is on" : "Saved",
						)
					}
				/>
			) : null}
		</div>
	);
}

export function WritingPage() {
	const settings = useWritingSettings();
	const status = useWritingStatus();
	const error = settings.error ?? status.error;
	return (
		<MemoryFrame
			section="writing"
			title="Page writing"
			subtitle="At night neod writes pages from your facts, in Notes under Memory."
			narrow
		>
			{settings.data && status.data ? (
				<Writing settings={settings.data} status={status.data} />
			) : error ? (
				<Banner kind="error" title="Page writing could not be read">
					{errorText(error)}
				</Banner>
			) : (
				<Skeleton />
			)}
		</MemoryFrame>
	);
}
