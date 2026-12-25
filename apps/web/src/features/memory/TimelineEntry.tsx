import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { plural } from "./model";
import { openable, visible } from "./safe-text";
import {
	clockText,
	duration,
	type Item,
	modelName,
	type Of,
} from "./timeline-model";
import { setTimeline } from "./timeline-store";

// One line of the timeline. Titles, subjects, branches and notes are words of others: text only, never markup.

export interface Ctx {
	computer: (id: string) => string;
	project: (id: string) => string;
	/** Opens a conversation at the row of a moment. */
	place: (session: string, at: number) => void;
	commit: (commit: Of<"commit">) => void;
	deleteNote: (id: string) => void;
}

export const Lines = ({
	added,
	removed,
}: {
	added: number;
	removed: number;
}) => (
	<span className="mm-stat">
		<b className="ok-t">+{added.toLocaleString("en-GB")}</b>{" "}
		<b className="bad-t">−{removed.toLocaleString("en-GB")}</b>
	</span>
);

const Row = ({
	at,
	icon,
	label,
	note,
	children,
}: {
	at: number;
	icon: IconName;
	label: string;
	note?: boolean;
	children: ReactNode;
}) => (
	<li className={note ? "tl-e is-note" : "tl-e"}>
		<span className="tl-time">{clockText(at)}</span>
		<span className="tl-ic" title={label}>
			<Icon name={icon} size="sm" />
			<span className="sr-only">{label}</span>
		</span>
		<div className="tl-main">{children}</div>
	</li>
);

const Late = ({ at }: { at: number | null }) =>
	at === null ? null : (
		<Badge kind="warn">
			<Icon name="clock" size="xs" />
			{`Arrived today ${clockText(at)}`}
		</Badge>
	);

const Who = ({
	ctx,
	project,
	device,
}: {
	ctx: Ctx;
	project: string;
	device: string | null;
}) => (
	<>
		<span className="tl-proj">
			<bdi>{ctx.project(project)}</bdi>
		</span>
		{device ? <span>{ctx.computer(device)}</span> : null}
	</>
);

const subjectOf = (commit: Of<"commit">) =>
	commit.subject ? visible(commit.subject) : `Commit ${commit.sha.slice(0, 7)}`;

function CommitSub({ ctx, commit }: { ctx: Ctx; commit: Of<"commit"> }) {
	const body = (
		<>
			<Icon name="git-commit" size="sm" />
			<span className="tl-sub-t">{subjectOf(commit)}</span>
			<Lines added={commit.added} removed={commit.removed} />
		</>
	);
	const { session } = commit;
	return (
		<li>
			{session ? (
				<button
					type="button"
					className="tl-subrow"
					onClick={() => ctx.place(session, commit.at)}
				>
					{body}
				</button>
			) : (
				<span className="tl-subrow">{body}</span>
			)}
		</li>
	);
}

const PR_STATE = {
	open: ["outline", "Open"],
	merged: ["info", "Merged"],
	closed: ["neutral", "Closed"],
} as const;

const FACT_KIND = {
	decision: "Decision",
	preference: "Preference",
	lesson: "Lesson",
	open: "Still open",
	fact: "Fact",
} as const;

const prTitle = (pr: Of<"pr">) =>
	pr.title
		? `Pull request ${pr.number}: ${visible(pr.title)}`
		: `Pull request ${pr.number}`;

/** To its place in the conversation; without one, to the page a computer saw it at. */
function PrLink({
	ctx,
	pr,
	className,
	children,
}: {
	ctx: Ctx;
	pr: Of<"pr">;
	className: string;
	children: ReactNode;
}) {
	const { session } = pr;
	const outside = pr.url ? openable(pr.url) : null;
	if (session)
		return (
			<button
				type="button"
				className={className}
				onClick={() => ctx.place(session, pr.at)}
			>
				{children}
			</button>
		);
	return outside ? (
		<a
			className={className}
			href={outside.href}
			target="_blank"
			rel="noreferrer"
		>
			{children}
		</a>
	) : (
		<span className={className}>{children}</span>
	);
}

function SessionRow({
	ctx,
	item,
	limit,
	more,
}: {
	ctx: Ctx;
	item: Item & { entry: Of<"session"> };
	/** How many commits are shown. */
	limit: number;
	more: () => void;
}) {
	const s = item.entry;
	const title = s.title ? visible(s.title) : "Session, numbers only";
	const hidden = item.commits.length - limit;
	return (
		<Row at={s.at} icon="message-square" label="Session">
			{s.session ? (
				<a
					className="tl-title"
					href={`/memory/c/${s.session}`}
					onClick={() => setTimeline({ origin: "timeline" })}
				>
					{title}
				</a>
			) : (
				<span className="tl-title">{title}</span>
			)}
			<div className="tl-meta">
				<Who ctx={ctx} project={s.project} device={s.device} />
				<span>{duration(s.lastAt - s.at)}</span>
				{s.model ? <span>{modelName(s.model)}</span> : null}
				<Late at={s.late} />
			</div>
			{item.commits.length + item.prs.length > 0 ? (
				<ul className="tl-sub">
					{item.commits.slice(0, limit).map((commit) => (
						<CommitSub key={commit.sha} ctx={ctx} commit={commit} />
					))}
					{hidden > 0 ? (
						<li>
							<button
								type="button"
								className="tl-subrow tl-morec"
								onClick={more}
							>
								+ {plural(hidden, "more commit")}
							</button>
						</li>
					) : null}
					{item.prs.map((pr) => (
						<li key={pr.number}>
							<PrLink ctx={ctx} pr={pr} className="tl-subrow">
								<Icon name="git" size="sm" />
								<span className="tl-sub-t">{prTitle(pr)}</span>
								<Badge kind={PR_STATE[pr.state][0]}>
									{PR_STATE[pr.state][1]}
								</Badge>
							</PrLink>
						</li>
					))}
				</ul>
			) : null}
		</Row>
	);
}

export function EntryRow({
	ctx,
	item,
	limit,
	more,
}: {
	ctx: Ctx;
	item: Item;
	limit: number;
	more: () => void;
}) {
	const entry = item.entry;
	if (entry.kind === "session")
		return (
			<SessionRow
				ctx={ctx}
				item={{ ...item, entry }}
				limit={limit}
				more={more}
			/>
		);
	if (entry.kind === "commit") {
		const label = entry.byClaude ? "Commit" : "Commit made by hand";
		const { session } = entry;
		return (
			<Row at={entry.at} icon="git-commit" label={label}>
				<button
					type="button"
					className="tl-title"
					onClick={() =>
						session ? ctx.place(session, entry.at) : ctx.commit(entry)
					}
				>
					{subjectOf(entry)}
				</button>
				<div className="tl-meta">
					<Who ctx={ctx} project={entry.project} device={entry.device} />
					{entry.byClaude ? null : <span>commit by hand</span>}
					<Lines added={entry.added} removed={entry.removed} />
					<Late at={entry.late} />
				</div>
			</Row>
		);
	}
	if (entry.kind === "pr")
		return (
			<Row at={entry.at} icon="git" label="Pull request">
				<PrLink ctx={ctx} pr={entry} className="tl-title">
					{prTitle(entry)}
				</PrLink>
				<div className="tl-meta">
					<Who ctx={ctx} project={entry.project} device={entry.device} />
					<span>{PR_STATE[entry.state][1]}</span>
					<Late at={entry.late} />
				</div>
			</Row>
		);
	if (entry.kind === "fact")
		return (
			<Row at={entry.at} icon="brain" label="Fact">
				<p className="tl-note">
					<a href={`/memory/facts/${entry.id}`}>{visible(entry.text)}</a>
				</p>
				<div className="tl-meta">
					<Who ctx={ctx} project={entry.project} device={null} />
					<span>{FACT_KIND[entry.factKind]}</span>
					{entry.level === "guess" ? (
						<Badge kind="warn">A guess</Badge>
					) : entry.level === "owner" ? null : (
						<Badge kind="neutral">Not confirmed</Badge>
					)}{" "}
				</div>
			</Row>
		);
	return (
		<Row at={entry.at} icon="notebook" label="Your note" note>
			<p className="tl-note">{visible(entry.text)}</p>
			<div className="tl-meta">
				<span className="tl-proj">Your note</span>
				{entry.project ? (
					<span>
						<bdi>{ctx.project(entry.project)}</bdi>
					</span>
				) : null}
				<button
					type="button"
					className="btn btn-link"
					onClick={() => ctx.deleteNote(entry.id)}
				>
					Delete
				</button>
			</div>
		</Row>
	);
}

/** A commit without a conversation to open: what neod keeps of it. */
export function CommitDialog({
	ctx,
	commit,
	onClose,
}: {
	ctx: Ctx;
	commit: Of<"commit">;
	onClose: () => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			icon="git-commit"
			title={subjectOf(commit)}
			subtitle={
				commit.byClaude
					? "No conversation of this session is kept, so there is nothing to open."
					: "A commit you made by hand, without Claude Code, so there is no conversation to open."
			}
			size="sm"
		>
			<dl className="kv">
				<dt>Project</dt>
				<dd>
					<bdi>{ctx.project(commit.project)}</bdi>
				</dd>
				<dt>Computer</dt>
				<dd>{ctx.computer(commit.device)}</dd>
				{commit.branch ? (
					<>
						<dt>Branch</dt>
						<dd className="mono">{visible(commit.branch)}</dd>
					</>
				) : null}
				<dt>Commit</dt>
				<dd className="mono">{commit.sha.slice(0, 7)}</dd>
				<dt>When</dt>
				<dd>
					{new Date(commit.at).toLocaleDateString("en-GB", {
						day: "numeric",
						month: "long",
					})}
					, {clockText(commit.at)}
				</dd>
				<dt>Changed lines</dt>
				<dd>
					<Lines added={commit.added} removed={commit.removed} />
				</dd>
			</dl>
			<p className="mm-p mt12">
				neod keeps the message, the branch and the numbers. It does not keep
				file contents from Git.
			</p>
		</Dialog>
	);
}
