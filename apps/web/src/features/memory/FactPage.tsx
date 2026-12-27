import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { errorText, neoCode } from "@/lib/errors";
import { formatDate } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { CorrectDialog, DeleteFactDialog, ReplaceDialog } from "./FactDialogs";
import { ConfirmSameDialog, FactTopics, SameFacts } from "./FactLinks";
import { useFactChange } from "./fact-actions";
import { FactTags } from "./fact-parts";
import type { FactRow } from "./facts-api";
import {
	doubtOf,
	doubtText,
	historyOf,
	historyWhen,
	KINDS,
	levelWhy,
	tellLine,
} from "./facts-model";
import { MemoryFrame } from "./MemoryFrame";
import { showInMap } from "./map/show";
import { mapSource } from "./map/source";
import { type Names, nameOf } from "./model";
import { useFact, useNames, useProjects } from "./queries";
import { visible } from "./safe-text";

const Card = ({
	title,
	children,
}: {
	title: string;
	children: React.ReactNode;
}) => (
	<section className="card" aria-label={title}>
		<div className="card-h">
			<h2 className="card-title">{title}</h2>
		</div>
		<div className="card-b">{children}</div>
	</section>
);

/** The sentence the fact rests on; one that already stands above as the owner's is not said twice. */
const Quote = ({ fact }: { fact: FactRow }) =>
	fact.title ? null : fact.quote === null ? (
		<p className="mm-p">No single sentence says this.</p>
	) : (
		<blockquote className="mf-quote" dir="auto">
			{visible(fact.quote)}
		</blockquote>
	);

const title = (fact: FactRow) =>
	fact.sourceTitle ? `“${visible(fact.sourceTitle)}”` : null;

const OpenAt = ({ session, number }: { session: string; number: number }) => (
	<p className="mt8">
		<a className="btn btn-sm" href={`/memory/c/${session}/${number}`}>
			Open at this place
		</a>
	</p>
);

/** Where the fact comes from, as it happened, with the way to the place where it can be read. */
function Source({ fact, names }: { fact: FactRow; names: Names }) {
	const { source, origin } = fact;
	const day = formatDate(fact.happenedAt);
	const device = source.type === "chat" ? undefined : source.device;
	const where = [device ? nameOf(names, device) : null, day]
		.filter(Boolean)
		.join(" · ");
	const words = fact.level === "said" ? " from your words" : "";
	if (origin === "app")
		return <p className="mm-p">You wrote it on this page on {day}.</p>;
	if (origin === "note")
		return (
			<>
				<p className="mm-p">
					It was one of the Assistant’s notes before facts existed.
				</p>
				<p className="t12 dim">{day}</p>
			</>
		);
	if (origin === "command")
		return <p className="mm-p">You typed /neo-remember on {where}.</p>;
	if (origin === "import")
		return (
			<>
				<Quote fact={fact} />
				<p className="mm-p">
					Drawn from the notes imported from claude-mem, {where}.
				</p>
			</>
		);
	if (origin === "assistant")
		return (
			<>
				<Quote fact={fact} />
				<p className="mm-p">
					The Assistant noted it{words}
					{source.type === "chat" ? `, in ${title(fact) ?? "a chat"}` : ""},{" "}
					{day}.
				</p>
				{source.type === "chat" ? (
					<a className="btn btn-sm" href={`/assistant/${source.chat}`}>
						Open the chat
					</a>
				) : null}
			</>
		);
	const byClaude =
		origin === "claude" || (origin === "session" && source.type === "none");
	if (source.type === "session" && !source.stored)
		return (
			<>
				<p className="mm-p">
					{byClaude ? `Claude noted it${words}. ` : ""}
					The conversation is not kept: this project keeps only facts.
					{fact.title ? "" : " There is no quote either."}
				</p>
				<p className="t12 dim">{where}</p>
			</>
		);
	if (byClaude)
		return (
			<>
				<Quote fact={fact} />
				<p className="mm-p">
					Claude noted it{words}, {where}.
				</p>
				{source.type === "session" && fact.sourceTitle !== null ? (
					<OpenAt session={source.session} number={source.number} />
				) : null}
			</>
		);
	if (source.type === "chat")
		return (
			<>
				<Quote fact={fact} />
				<p className="mm-p">
					Drawn from the Assistant chat {title(fact) ?? "a chat"}, {day}.
				</p>
				<a className="btn btn-sm" href={`/assistant/${source.chat}`}>
					Open the chat
				</a>
			</>
		);
	if (source.type === "session")
		return fact.sourceTitle === null ? (
			<>
				<Quote fact={fact} />
				<p className="mm-p">
					The conversation is no longer kept. The fact stays.
				</p>
			</>
		) : (
			<>
				<Quote fact={fact} />
				<p className="mm-p">From {title(fact) ?? "a conversation"}</p>
				<p className="t12 dim">{where}</p>
				<OpenAt session={source.session} number={source.number} />
			</>
		);
	return (
		<>
			<Quote fact={fact} />
			<p className="t12 dim">{where}</p>
		</>
	);
}

/** What was true when. */
function History({ fact, chain }: { fact: FactRow; chain: FactRow[] }) {
	if (chain.length === 1 && fact.state === "current")
		return (
			<p className="mm-p">
				True since {formatDate(fact.happenedAt)}. Nothing has replaced it.
			</p>
		);
	return (
		<ol className="mf-hist">
			{chain.map((other) => (
				<li
					key={other.id}
					className={[
						other.id === fact.id ? "is-here" : "",
						other.state === "current" ? "" : "is-past",
					]
						.join(" ")
						.trim()}
				>
					<span className="mf-when">{historyWhen(other)}</span>
					{other.id === fact.id ? (
						<>
							<b dir="auto">{visible(other.text)}</b>
							<small>This fact</small>
						</>
					) : (
						<>
							<a href={`/memory/facts/${other.id}`} dir="auto">
								{visible(other.text)}
							</a>
							<small>
								{other.state !== "current"
									? "Before"
									: other.replaces
										? "Replaced the older one"
										: "Current again"}
							</small>
						</>
					)}
				</li>
			))}
		</ol>
	);
}

type Open = "correct" | "replace" | "delete" | "confirm" | "wrong";

const back = { label: "Facts", href: "/memory/facts" };

export function FactPage({ id }: { id: string }) {
	const query = useFact(id);
	const names = useNames();
	const projects = useProjects().data;
	const go = useGo();
	const { busy, run } = useFactChange();
	const [open, setOpen] = useState<Open>();
	const fact = query.data?.fact;

	if (!fact || fact.id !== id) {
		const gone = neoCode(query.error) === "NOT_FOUND";
		return (
			<MemoryFrame section="facts" title="Fact" back={back}>
				{gone ? (
					<Empty
						icon="search-x"
						title="This fact was deleted"
						text="It is no longer in neod."
						actions={
							<a className="btn" href="/memory/facts">
								All facts
							</a>
						}
					/>
				) : query.error ? (
					<Banner kind="error" title="The fact cannot be read">
						{errorText(query.error)}
					</Banner>
				) : (
					<Skeleton kind="rows" />
				)}
			</MemoryFrame>
		);
	}

	const history = query.data?.history ?? [];
	const chain = historyOf(fact, history);
	const project =
		fact.project === null
			? "No project"
			: (projects?.find((p) => p.id === fact.project)?.name ?? "A project");
	const markShown = (shown?: string[]) =>
		void run(
			() =>
				trpcClient.memory.facts.wrong.mutate({
					ids: [fact.id],
					...(shown ? { shown } : {}),
				}),
			{
				title: "Marked wrong",
				sub: fact.replaces
					? "The older fact is current again, but not confirmed. neod won’t learn this one again."
					: "neod won’t learn it again.",
			},
		);
	const restore = () =>
		void run(() => trpcClient.memory.facts.restore.mutate({ id: fact.id }), {
			title: "Current again",
		});
	const same = query.data?.same ?? [];
	const confirmShown = (shown?: string[]) =>
		void run(
			() =>
				trpcClient.memory.facts.confirm.mutate({
					id: fact.id,
					...(shown ? { shown } : {}),
				}),
			{
				title: "Saved as yours",
				sub: fact.contradicts
					? "The one it spoke against is in the history."
					: "Claude is told it at the start as yours.",
			},
		);
	// said in other words too: every wording is shown first
	const confirm = () => (same.length > 0 ? setOpen("confirm") : confirmShown());
	const markWrong = () => (same.length > 0 ? setOpen("wrong") : markShown());
	// what nobody confirmed: the sentence above the buttons asks for this; a doubted one has it in its banner
	const unconfirmed =
		fact.state === "current" &&
		(fact.level === "seen" || fact.level === "said") &&
		!doubtOf(fact);
	const action = (
		label: string,
		onClick: () => void,
		rest: Partial<React.ComponentProps<typeof Button>> = {},
	) => (
		<Button size="sm" disabled={busy} onClick={onClick} {...rest}>
			{label}
		</Button>
	);

	return (
		<MemoryFrame
			section="facts"
			title="Fact"
			subtitle={`${visible(project)} · ${KINDS[fact.kind]}`}
			back={back}
			narrow
		>
			{doubtOf(fact) ? (
				<div className="mm-gap">
					<Banner kind="warn" title="Is this right?">
						{doubtText(fact)}
						<span className="row g8 wrap-f mt8">
							{action("It is wrong", markWrong, { variant: "primary" })}
							{action("It is true", confirm)}
							{fact.contradicts ? (
								<a
									className="btn btn-sm btn-ghost"
									href={`/memory/facts/${fact.contradicts}`}
								>
									See the other one
								</a>
							) : null}
						</span>
					</Banner>
				</div>
			) : null}
			<section className="card mm-gap">
				<div className="card-b">
					<div className="mf-tags">
						<FactTags fact={fact} />
					</div>
					<p
						className={fact.state === "current" ? "mf-text" : "mf-text is-past"}
						dir="auto"
					>
						{visible(fact.title ?? fact.text)}
					</p>
					{fact.title ? (
						<>
							<blockquote className="mf-quote" dir="auto">
								{visible(fact.text)}
							</blockquote>
							<p className="t12 dim">
								Your words, typed on {formatDate(fact.happenedAt)}. The line
								above is only a title.
							</p>
						</>
					) : null}
					{fact.title ? null : <p className="mm-p">{levelWhy(fact)}</p>}
					<p className="mm-p">{tellLine(fact)}</p>
					<div className="row g8 wrap-f mt16">
						{fact.faded
							? action(
									"Bring back",
									() =>
										void run(
											() =>
												trpcClient.memory.facts.keep.mutate({ id: fact.id }),
											{ title: "Back", sub: "It does not fade again." },
										),
									{ variant: "primary" },
								)
							: null}
						{fact.state === "wrong" ? (
							action("It is not wrong", restore, { variant: "primary" })
						) : fact.state === "replaced" ? (
							action("Make it current again", restore)
						) : (
							<>
								{unconfirmed
									? action("It is true", confirm, { variant: "primary" })
									: null}
								{action("Correct…", () => setOpen("correct"), {
									variant: unconfirmed ? undefined : "primary",
								})}
								{action("Replace with…", () => setOpen("replace"))}
								{action(
									fact.pinned ? "Unpin" : "Pin",
									() =>
										void run(
											() =>
												trpcClient.memory.facts.pin.mutate({
													id: fact.id,
													on: !fact.pinned,
												}),
											fact.pinned
												? { title: "Unpinned" }
												: {
														title: "Pinned",
														sub: "It comes first in what Claude is told.",
													},
										),
									{ icon: "pin" },
								)}
								{action("Mark wrong", markWrong)}
							</>
						)}
						{mapSource ? (
							<Button
								size="sm"
								icon="network"
								onClick={() =>
									showInMap(
										{
											id: fact.id,
											project: fact.project,
											date: fact.happenedAt,
										},
										go,
									)
								}
							>
								Show in map
							</Button>
						) : null}
						{action("Delete…", () => setOpen("delete"), { variant: "danger" })}
					</div>
				</div>
			</section>
			<div className="stack-16">
				<FactTopics fact={fact} />
				<SameFacts fact={fact} same={same} />
				<Card title={same.length > 0 ? "This one" : "Where it comes from"}>
					<Source fact={fact} names={names} />
				</Card>
				<Card title="History">
					<History fact={fact} chain={chain} />
				</Card>
			</div>

			{open === "correct" ? (
				<CorrectDialog
					fact={fact}
					onClose={() => setOpen(undefined)}
					onDone={(next) => {
						setOpen(undefined);
						go(`/memory/facts/${next}`);
					}}
				/>
			) : null}
			{open === "replace" ? (
				<ReplaceDialog
					fact={fact}
					onClose={() => setOpen(undefined)}
					onDone={(by) => {
						setOpen(undefined);
						go(`/memory/facts/${by}`);
					}}
				/>
			) : null}
			{open === "confirm" || open === "wrong" ? (
				<ConfirmSameDialog
					fact={fact}
					same={same}
					wrong={open === "wrong"}
					onClose={() => setOpen(undefined)}
					onConfirm={(shown) => {
						setOpen(undefined);
						if (open === "wrong") markShown(shown);
						else confirmShown(shown);
					}}
				/>
			) : null}
			{open === "delete" ? (
				<DeleteFactDialog
					fact={fact}
					same={same}
					onClose={() => setOpen(undefined)}
					onDone={() => {
						setOpen(undefined);
						go("/memory/facts");
					}}
				/>
			) : null}
		</MemoryFrame>
	);
}
