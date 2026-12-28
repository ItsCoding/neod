import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { factCount } from "./facts-model";
import { MemoryFrame } from "./MemoryFrame";
import { plural } from "./model";
import { visible } from "./safe-text";
import { type TopicRow, useLinkChange, useSort, useTopics } from "./topics-api";
import "./topics.css";

/** "Keep both" for a pair that looks alike: remembered by this browser, ids only. */
const KEPT = "neo-memory-topics-kept";
const keptPairs = (): string[] => {
	try {
		const stored = JSON.parse(localStorage.getItem(KEPT) ?? "[]");
		return Array.isArray(stored) ? stored.map(String) : [];
	} catch {
		return [];
	}
};

/** "N facts have no topic yet", with the way to sort them in. */
export function SortOffer() {
	const sort = useSort().data;
	if (!sort || sort.run || sort.unsorted === 0) return null;
	return (
		<div className="mm-gap">
			<Banner title={`${factCount(sort.unsorted)} have no topic yet`}>
				They were drawn before topics existed. Sort them in to connect them.
				<span className="row g8 wrap-f mt8">
					<a className="btn btn-sm btn-primary" href="/memory/sort">
						See what it costs
					</a>
				</span>
			</Banner>
		</div>
	);
}

function TopicLink({ topic }: { topic: TopicRow }) {
	const shared = topic.projects.filter((p) => p.project !== null).length;
	return (
		<a className="lrow is-link mt-row" href={`/memory/topics/${topic.id}`}>
			<span className={shared > 1 ? "mt-mark" : "mt-mark is-one"} />
			<div className="name-2">
				<b dir="auto">{visible(topic.name)}</b>
				<span className="mf-meta">
					<span>
						{shared > 1
							? plural(shared, "project")
							: visible(topic.projects[0]?.name ?? "No project")}
					</span>
					<span>{factCount(topic.facts)}</span>
				</span>
			</div>
		</a>
	);
}

export function TopicsPage() {
	const query = useTopics();
	const { busy, run } = useLinkChange();
	const [kept, setKept] = useState(keptPairs);
	const data = query.data;
	const shown = data?.topics.filter((t) => !t.hidden) ?? [];
	const hidden = data?.topics.filter((t) => t.hidden) ?? [];
	const nameOf = (id: string) => data?.topics.find((t) => t.id === id);
	const pair = data?.alike.find((p) => !kept.includes(`${p.from} ${p.into}`));
	const [from, into] = pair
		? [nameOf(pair.from), nameOf(pair.into)]
		: [undefined, undefined];
	const keep = () => {
		if (!pair) return;
		const next = [...kept, `${pair.from} ${pair.into}`].slice(-200);
		setKept(next);
		try {
			localStorage.setItem(KEPT, JSON.stringify(next));
		} catch {
			// private browsing: asked again next time
		}
	};

	return (
		<MemoryFrame
			section="topics"
			title="Topics"
			subtitle="What your facts are about. neod names them; you can rename, merge and hide."
		>
			<SortOffer />
			{pair && from && into ? (
				<div className="mm-gap">
					<Banner title="These two look alike">
						“{visible(from.name)}” ({factCount(from.facts)}) and “
						{visible(into.name)}” ({factCount(into.facts)}).
						<span className="row g8 wrap-f mt8">
							<Button
								size="sm"
								variant="primary"
								disabled={busy}
								onClick={() =>
									void run(
										() =>
											trpcClient.memory.topics.merge.mutate({
												id: from.id,
												into: into.id,
											}),
										"Merged",
									)
								}
							>
								Merge into {visible(into.name)}
							</Button>
							<Button size="sm" onClick={keep}>
								Keep both
							</Button>
						</span>
					</Banner>
				</div>
			) : null}
			{data === undefined ? (
				query.error ? (
					<Banner kind="error" title="The topics cannot be read">
						{errorText(query.error)}
					</Banner>
				) : (
					<Skeleton kind="rows" />
				)
			) : data.topics.length === 0 ? (
				<Empty
					icon="diamond"
					title="No topics yet"
					text="neod names them as it draws facts."
				/>
			) : (
				<>
					<div className="card">
						<div className="list">
							{shown.map((topic) => (
								<TopicLink key={topic.id} topic={topic} />
							))}
						</div>
					</div>
					{hidden.length > 0 ? (
						<section className="card mt16" aria-label="Hidden">
							<div className="card-h">
								<h2 className="card-title">Hidden</h2>
							</div>
							<div className="list">
								{hidden.map((topic) => (
									<TopicLink key={topic.id} topic={topic} />
								))}
							</div>
						</section>
					) : null}
				</>
			)}
		</MemoryFrame>
	);
}
