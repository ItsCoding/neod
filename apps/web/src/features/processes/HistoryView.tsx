import {
	type HistoryShare,
	type HistoryUser,
	PROCESS_HISTORY_KEEP_MS,
	type ProcessHistoryTop,
} from "@neo/shared";
import clsx from "clsx";
import { Fragment } from "react";
import { Badge, Chips } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { useShownBox } from "@/features/activity/box-context";
import { ConfirmCancelledError } from "@/features/auth/ConfirmDialog";
import { useWideLayout } from "@/features/native/app-host";
import { errorText } from "@/lib/errors";
import { formatTime, formatWeekdayDate } from "@/lib/format";
import { HistoryBars } from "./HistoryBars";
import { chartShares, type Unit } from "./history-chart";
import {
	amountText,
	badgeMinutes,
	boxHeadline,
	coverageNotes,
	filesSeen,
	type HistoryRange,
	headline,
	noUsers,
	RANGE_OPTIONS,
	type Reason,
	reasons,
	type Span,
	shareRow,
	spanText,
} from "./history-texts";
import { CertaintyBadge, ShareSquare } from "./marks";
import { appLabel, count } from "./texts";
import { type HistoryLook, useHistory } from "./useHistory";

/**
 * The History part (design 5.4): a chart of what this server moved on the NAS, and for the chosen time one sentence, who
 * was behind it as far as neod knows, the shares' numbers and the biggest users. Read-only.
 */

type Change = (change: (before: HistoryLook) => HistoryLook) => void;

const UNIT_OPTIONS = [
	{ value: "data", label: "Data" },
	{ value: "requests", label: "Requests" },
];

const KEPT =
	"neod keeps the 10 biggest users of each minute for 7 days, and up to 5 more with files on a moving share. Of a command line it keeps only the program, with a sub-command or script name where that is safe.";

/** As `KEPT`, without what is kept for the NAS shares a second box does not have. */
const KEPT_OF_A_BOX =
	"neod keeps the 10 biggest users of each minute for 7 days. Of a command line it keeps only the program, with a sub-command or script name where that is safe.";

const loadError = (error: unknown, box: string): string =>
	error instanceof ConfirmCancelledError
		? `Confirm your sign-in to see the history of ${box}.`
		: errorText(error);

function Failed({ error, retry }: { error: unknown; retry: () => void }) {
	const box = useShownBox()?.name ?? "this host";
	return (
		<Card>
			<Empty
				icon="clock"
				title="The history could not be read"
				text={loadError(error, box)}
				actions={<RetryButton onClick={retry} />}
			/>
		</Card>
	);
}

export function HistoryView({
	look,
	onChange,
}: {
	look: HistoryLook;
	onChange: Change;
}) {
	const wide = useWideLayout();
	const box = useShownBox()?.name;
	const { timeZone, window, timeline, top } = useHistory(look, !wide);
	// a box has no NAS requests to choose: its chart is its disk's traffic
	const unit: Unit = box ? "data" : look.unit;
	const set = (change: Partial<HistoryLook>) =>
		onChange((before) => ({ ...before, ...change }));
	const drawn = timeline.data;
	const [x, y] = look.chosen ? spanText(look.chosen, timeZone) : ["", ""];
	const noChart = timeline.isError && !drawn;
	const noReport = top.isError && !top.data;

	return (
		<div className="prc-history">
			<div className="prc-htools">
				<Chips
					label="Range"
					options={RANGE_OPTIONS}
					value={look.range}
					// also the range that is already chosen: it then ends now
					onValueChange={(range) =>
						set({
							range: range as HistoryRange,
							chosen: null,
							at: Date.now(),
						})
					}
				/>
				{box ? null : (
					<Segmented
						label="Chart shows"
						options={UNIT_OPTIONS}
						value={look.unit}
						onValueChange={(unit) => set({ unit: unit as Unit })}
					/>
				)}
			</div>
			{noChart ? (
				<Failed
					error={timeline.error}
					retry={() => {
						void timeline.refetch();
						// one card stands for both halves when neither could be read
						if (noReport) void top.refetch();
					}}
				/>
			) : (
				<Card>
					<div className={clsx(timeline.isPlaceholderData && "prc-stale")}>
						<p className="card-sub prc-unit">
							{box
								? `Disk traffic of ${box}, MB/s`
								: unit === "data"
									? "NAS traffic of this server, MB/s"
									: "NAS requests of this server, per minute"}
						</p>
						{drawn ? (
							<>
								<HistoryBars
									// a box has no share counters: what was recorded of it is what counts
									bars={
										box
											? drawn.bars.map((bar) => ({
													...bar,
													shareSeconds: bar.recordedSeconds,
												}))
											: drawn.bars
									}
									of={box}
									range={drawn.range}
									unit={unit}
									narrow={!wide}
									timeZone={timeZone}
									chosen={look.chosen}
									onChoose={(chosen: Span | null) => set({ chosen })}
								/>
								<Legend
									of={box}
									shares={chartShares(drawn.bars)}
									unit={unit}
									unknown={drawn.bars.some((bar) =>
										bar.shares.some(
											(s) => s.unknownBytes > 0 || s.unknownRequests > 0,
										),
									)}
								/>
							</>
						) : (
							<Skeleton kind="block" />
						)}
						<div className="prc-selbar">
							{look.chosen ? (
								<>
									<span>
										Chosen: {x} to {y}
									</span>
									<button
										type="button"
										className="btn btn-secondary btn-sm"
										onClick={() => set({ chosen: null })}
									>
										Show the whole range
									</button>
								</>
							) : (
								<span>
									{wide
										? "Drag across the chart to choose a time."
										: "Tap a bar to choose a time."}
								</span>
							)}
						</div>
					</div>
				</Card>
			)}
			{noReport ? (
				noChart ? null : (
					<Failed error={top.error} retry={() => void top.refetch()} />
				)
			) : top.data ? (
				<div
					className={clsx("prc-span", top.isPlaceholderData && "prc-stale")}
					aria-busy={top.isPlaceholderData}
				>
					{/* an old answer keeps its own times: its numbers are never said of another span */}
					<SpanReport
						top={top.data.top}
						span={top.data.span}
						keptFrom={top.data.askedAt - PROCESS_HISTORY_KEEP_MS}
						timeZone={timeZone}
						look={look}
						onChange={onChange}
					/>
				</div>
			) : (
				<Card>
					<p className="dim">Reading the history…</p>
				</Card>
			)}
			{timeline.data?.start && timeline.data.start > window.from ? (
				<p className="prc-foot">
					{box ? KEPT_OF_A_BOX : KEPT} The history starts{" "}
					{formatWeekdayDate(timeline.data.start, timeZone)},{" "}
					{formatTime(timeline.data.start, timeZone)}.
				</p>
			) : (
				<p className="prc-foot">{box ? KEPT_OF_A_BOX : KEPT}</p>
			)}
		</div>
	);
}

function Legend({
	shares,
	unit,
	unknown,
	of,
}: {
	/** A second box's legend: its disk alone. */
	of?: string | undefined;
	shares: string[];
	unit: Unit;
	/** There is something neod could not look at. */
	unknown: boolean;
}) {
	return (
		<div className="prc-hlegend">
			{shares.map((share) => (
				<span className="prc-key" key={share}>
					<ShareSquare share={share} />
					{share}
				</span>
			))}
			{of ? null : (
				<span className="prc-key">
					<i className="prc-sq prc-key-unnamed" />
					Not named
				</span>
			)}
			{unknown ? (
				<span className="prc-key">
					<i className="prc-sq prc-key-unknown" />
					Not known
				</span>
			) : null}
			<span className="prc-key">
				<i className="prc-sq prc-key-gap" />
				Not recorded
			</span>
			{unit === "data" ? (
				<span className="prc-key">
					<i className="prc-key-disk" />
					Disk of {of ?? "this server"}
				</span>
			) : null}
		</div>
	);
}

const REASON_BADGE: Record<Reason["kind"], React.ReactNode> = {
	likely: <CertaintyBadge certainty="likely" />,
	open: <CertaintyBadge certainty="open" />,
	unnamed: <Badge>Not named</Badge>,
	unknown: (
		<Badge kind="outline" className="prc-unknown">
			Not known
		</Badge>
	),
};

function ReasonLine({ reason }: { reason: Reason }) {
	return (
		<li className="prc-why">
			{REASON_BADGE[reason.kind]}
			<span>
				{reason.program ? <b className="mono">{reason.program}</b> : null}
				{reason.text}
				{reason.programs.length > 0 ? (
					<>
						{" "}
						{reason.programs.map((program, i) => (
							<span key={program}>
								{i > 0 ? ", " : ""}
								<b className="mono">{program}</b>
							</span>
						))}
						{reason.after}
					</>
				) : null}
			</span>
		</li>
	);
}

function SpanReport({
	top,
	span,
	keptFrom,
	timeZone,
	look,
	onChange,
}: {
	top: ProcessHistoryTop;
	span: Span;
	keptFrom: number;
	timeZone?: string;
	look: HistoryLook;
	onChange: Change;
}) {
	const box = useShownBox()?.name;
	const { line, when } = box
		? boxHeadline(box, top, span, timeZone, keptFrom)
		: headline(top, span, timeZone, keptFrom);
	const notes = coverageNotes(top, span, keptFrom);
	const why = reasons(top, span);
	// the box's headline says it already
	const unseen = box ? null : noUsers(top);
	return (
		<>
			<Card>
				<p className="prc-headline" role="status">
					{line}
				</p>
				{when ? <p className="dim">{when}</p> : null}
				{notes.map((note) => (
					<p className="prc-coverage" key={note}>
						{note}
					</p>
				))}
				{why.length > 0 ? (
					<ul className="prc-reasons">
						{why.map((r) => (
							<ReasonLine key={`${r.share} ${r.kind}`} reason={r} />
						))}
					</ul>
				) : null}
			</Card>
			{top.shares.length > 0 ? (
				<Card flush>
					<ul className="prc-sharerows">
						{top.shares.map((share) => (
							<li className="prc-sharerow" key={share.share}>
								<ShareSquare share={share.share} />
								<span>{shareRow(share)}</span>
							</li>
						))}
					</ul>
				</Card>
			) : null}
			{top.users.length > 0 ? (
				<>
					<h3 className="prc-users-title">Biggest users</h3>
					<Users
						users={top.users}
						shares={top.shares}
						look={look}
						onChange={onChange}
					/>
				</>
			) : unseen ? (
				<p className="prc-coverage">{unseen}</p>
			) : null}
		</>
	);
}

const userKey = (user: HistoryUser): string =>
	JSON.stringify([
		user.app.kind,
		user.app.name,
		user.app.service,
		user.program,
	]);

const userName = (user: HistoryUser): string =>
	user.processes > 1
		? `${user.program} ×${count(user.processes)}`
		: user.program;

const COMMAND_TITLE =
	"The program, with a sub-command or script name where that is safe. Not the whole command line.";

function Users({
	users,
	shares,
	look,
	onChange,
}: {
	users: readonly HistoryUser[];
	/** What the sentence above says of each share. */
	shares: readonly HistoryShare[];
	look: HistoryLook;
	onChange: Change;
}) {
	const wide = useWideLayout();
	const toggle = (key: string) =>
		onChange((before) => {
			const open = new Set(before.open);
			if (!open.delete(key)) open.add(key);
			return { ...before, open };
		});
	const box = useShownBox();
	const rows = users.map((user) => {
		const key = userKey(user);
		return { key, user, open: look.open.has(key) };
	});
	if (!wide)
		return (
			<Card flush className="prc-users">
				<ul>
					{rows.map(({ key, user, open }) => (
						<li className="prc-ucard" key={key}>
							<button
								type="button"
								className="prc-ubtn"
								aria-expanded={open}
								onClick={() => toggle(key)}
							>
								<span className="prc-card-top">
									<span className="name-2">
										<b className="mono">
											<span className="prc-exp" aria-hidden="true">
												{open ? "▾" : "▸"}
											</span>
											{userName(user)}
										</b>
										<span>{appLabel(user.app)}</span>
									</span>
									<span className="prc-rw">
										Read {amountText(user.readBytes)}
										<br />
										Write {amountText(user.writeBytes)}
										<br />
										<span className="dim">
											Network {amountText(user.netBytes)}
										</span>
									</span>
								</span>
								<UsedShares user={user} shares={shares} />
							</button>
							{open ? <UserDetail user={user} /> : null}
						</li>
					))}
				</ul>
			</Card>
		);
	return (
		<Card flush className="tbl-card">
			<table className="tbl prc-tbl" aria-label="Biggest users">
				<colgroup>
					<col />
					<col className="prc-c-app" />
					<col className="prc-c-rw" />
					<col className="prc-c-rw" />
					<col className="prc-c-rw" />
					{box ? null : <col className="prc-c-used" />}
				</colgroup>
				<thead>
					<tr>
						<th>Process</th>
						<th>App</th>
						<th className="r">Read</th>
						<th className="r">Write</th>
						<th className="r">Network</th>
						{box ? null : <th>NAS</th>}
					</tr>
				</thead>
				<tbody>
					{rows.map(({ key, user, open }) => (
						<Fragment key={key}>
							{/* the name is the button, for the keyboard; a click anywhere on the row does the same */}
							<tr className="click" onClick={() => toggle(key)}>
								<td>
									<button
										type="button"
										className="prc-open"
										aria-expanded={open}
									>
										<span className="name-2">
											<b className="mono">
												<span className="prc-exp" aria-hidden="true">
													{open ? "▾" : "▸"}
												</span>
												{userName(user)}
											</b>
											{user.command ? (
												<span className="mono prc-cmd" title={COMMAND_TITLE}>
													{user.command}
												</span>
											) : null}
										</span>
									</button>
								</td>
								<td>
									<span className="prc-app">{appLabel(user.app)}</span>
								</td>
								<td className="r num">{amountText(user.readBytes)}</td>
								<td className="r num">{amountText(user.writeBytes)}</td>
								<td className="r num">{amountText(user.netBytes)}</td>
								{box ? null : (
									<td>
										<UsedShares user={user} shares={shares} />
									</td>
								)}
							</tr>
							{open ? (
								<tr className="prc-sub-row">
									<td colSpan={box ? 5 : 6}>
										<UserDetail user={user} />
									</td>
								</tr>
							) : null}
						</Fragment>
					))}
				</tbody>
			</table>
		</Card>
	);
}

/** Each share it had files open on, with the strongest badge it had there in the span. */
function UsedShares({
	user,
	shares,
}: {
	user: HistoryUser;
	shares: readonly HistoryShare[];
}) {
	// a box has no NAS shares
	if (useShownBox()) return null;
	if (user.nas.length === 0) return <span className="dim">–</span>;
	return (
		<span className="prc-used">
			{user.nas.map((use) => (
				<span className="prc-use" key={use.share}>
					<ShareSquare share={use.share} />
					{use.share}
					<CertaintyBadge
						certainty={use.certainty}
						minutes={badgeMinutes(shares, user, use)}
					/>
				</span>
			))}
		</span>
	);
}

function UserDetail({ user }: { user: HistoryUser }) {
	const { files, more } = filesSeen(user);
	return (
		<div className="prc-udetail">
			<p>
				Active in {count(user.minutes)}{" "}
				{user.minutes === 1 ? "minute" : "minutes"}
			</p>
			{files.length > 0 ? (
				<>
					<p className="prc-files-title">Files seen</p>
					<ul>
						{files.map((file) => (
							<li className="prc-seen" key={file.key} title={file.title}>
								{file.text}
								{file.title ? (
									<span className="sr-only">: {file.title}</span>
								) : null}
							</li>
						))}
						{more > 0 ? (
							<li className="prc-seen prc-more">and {count(more)} more</li>
						) : null}
					</ul>
				</>
			) : null}
		</div>
	);
}
