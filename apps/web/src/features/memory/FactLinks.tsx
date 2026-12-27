import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { formatDate } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import type { FactRow } from "./facts-api";
import { factCount, howSure, LEVELS } from "./facts-model";
import { plural } from "./model";
import { visible } from "./safe-text";
import { useFactTopics, useLinkChange } from "./topics-api";
import "./topics.css";

// What a fact's page shows about its links: the topics it is on, and the other facts that say the same.

/** The topics of one fact: taken off, or one added. */
export function FactTopics({ fact }: { fact: FactRow }) {
	const topics = useFactTopics(fact.id).data ?? [];
	const { busy, run } = useLinkChange();
	const [adding, setAdding] = useState(false);
	const [name, setName] = useState("");
	const add = async () => {
		const ok = await run(() =>
			trpcClient.memory.topics.add.mutate({ fact: fact.id, name }),
		);
		if (!ok) return;
		setAdding(false);
		setName("");
	};
	return (
		<section className="card" aria-label="Topics">
			<div className="card-h">
				<h2 className="card-title">Topics</h2>
			</div>
			<div className="card-b">
				<div className="row g8 wrap-f">
					{topics.map((topic) => (
						<span className="chip mt-chip" key={topic.id}>
							<a href={`/memory/topics/${topic.id}`} dir="auto">
								{visible(topic.name)}
							</a>
							<button
								type="button"
								aria-label={`Take off ${visible(topic.name)}`}
								disabled={busy}
								onClick={() =>
									void run(() =>
										trpcClient.memory.topics.remove.mutate({
											fact: fact.id,
											topic: topic.id,
										}),
									)
								}
							>
								×
							</button>
						</span>
					))}
					{topics.length < 3 ? (
						<Button size="sm" icon="plus" onClick={() => setAdding(true)}>
							Add topic
						</Button>
					) : null}
				</div>
				{topics
					.filter((topic) => topic.others > 0)
					.map((topic) => (
						<p className="mm-p mt-others" key={topic.id}>
							{plural(topic.others, "more fact")} on {visible(topic.name)} in
							other projects. They stay their own facts: neod joins only inside
							one project.
						</p>
					))}
			</div>
			{adding ? (
				<Dialog
					open
					onOpenChange={(open) => !open && !busy && setAdding(false)}
					title="Add a topic"
					size="sm"
					footer={
						<>
							<Button onClick={() => setAdding(false)} disabled={busy}>
								Cancel
							</Button>
							<Button
								variant="primary"
								loading={busy}
								disabled={name.trim() === ""}
								onClick={() => void add()}
							>
								Add
							</Button>
						</>
					}
				>
					<label className="mt-field">
						Topic
						<input
							className="control"
							maxLength={32}
							value={name}
							onChange={(event) => setName(event.target.value)}
						/>
					</label>
				</Dialog>
			) : null}
		</section>
	);
}

/** The words of every fact of a group, each as it was said. */
export function SaidWords({ facts }: { facts: FactRow[] }) {
	return (
		<>
			{facts.map((fact) => (
				<blockquote className="mt-words" dir="auto" key={fact.id}>
					{visible(fact.text)}
				</blockquote>
			))}
		</>
	);
}

/** The others that say the same: each keeps its own words and can be split off for good. */
export function SameFacts({ fact, same }: { fact: FactRow; same: FactRow[] }) {
	const { busy, run } = useLinkChange();
	if (same.length === 0) return null;
	const all = [fact, ...same];
	return (
		<section className="card" aria-label="Said the same">
			<div className="card-h">
				<h2 className="card-title">
					Where it comes from <span className="dim">{all.length}</span>
				</h2>
			</div>
			<div className="card-b">
				<p className="mm-p">
					Said {all.length} times. neod shows them as one fact; each keeps its
					own words.
				</p>
				{all.map((one) => (
					<div key={one.id}>
						<blockquote className="mt-words" dir="auto">
							{visible(one.text)}
						</blockquote>
						<p className="t12 dim">
							{LEVELS[howSure(one)].label} · {formatDate(one.happenedAt)}
							{one.id === fact.id ? " · this page" : null}
						</p>
						{one.id === fact.id ? null : (
							<div className="row g8 wrap-f">
								<a
									className="btn btn-sm btn-ghost"
									href={`/memory/facts/${one.id}`}
								>
									Open
								</a>
								<Button
									size="sm"
									disabled={busy}
									onClick={() =>
										void run(
											() =>
												trpcClient.memory.facts.split.mutate({ id: one.id }),
											"Its own fact again",
										)
									}
								>
									Not the same
								</Button>
							</div>
						)}
					</div>
				))}
			</div>
		</section>
	);
}

/** "It is true" and "Mark wrong" of a fact said in other words too: every wording is shown before all of them change. */
export function ConfirmSameDialog({
	fact,
	same,
	wrong,
	onClose,
	onConfirm,
}: {
	fact: FactRow;
	same: FactRow[];
	wrong?: boolean;
	onClose: () => void;
	onConfirm: (shown: string[]) => void;
}) {
	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			title={wrong ? "Mark wrong?" : "It is true?"}
			subtitle={
				wrong
					? `All ${factCount(same.length + 1)} will be marked wrong.`
					: `All ${factCount(same.length + 1)} will count as yours.`
			}
			size="sm"
			footer={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button
						variant="primary"
						onClick={() => onConfirm(same.map((other) => other.id))}
					>
						{wrong ? "Mark wrong" : "It is true"}
					</Button>
				</>
			}
		>
			<SaidWords facts={[fact, ...same]} />
			<p className="t12 dim">
				If one of them says something else, close this and use “Not the same”.
			</p>
		</Dialog>
	);
}
