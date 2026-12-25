import type { MemoryProjectSummary } from "@neo/shared";
import { useState } from "react";
import { Icon } from "@/components/icons";
import { formatShortDate } from "@/lib/format";
import { FactTags } from "./fact-parts";
import type { FactRow } from "./facts-api";
import { factCount, KINDS } from "./facts-model";
import { plural } from "./model";
import { SafeText, visible, wordMarks } from "./safe-text";
import type { ChatHit } from "./use-search";

/** How many facts stand above the conversations before "more" is asked for. */
const SHOWN = 4;

function FactHit({
	fact,
	project,
	words,
}: {
	fact: FactRow;
	project: string;
	words: string[];
}) {
	return (
		<a
			className="mm-hit"
			data-map-id={fact.id}
			href={`/memory/facts/${fact.id}`}
		>
			<div className="mm-hit-h">
				<span className="mm-kind">
					<Icon name="diamond" size="sm" />
					{KINDS[fact.kind]}
				</span>
				<bdi className="mm-hit-p">{visible(project)}</bdi>
				<FactTags fact={fact} />
				<span className="mm-hit-time">{formatShortDate(fact.happenedAt)}</span>
			</div>
			<div
				className={
					fact.state === "replaced" ? "mm-hit-t mf-struck" : "mm-hit-t"
				}
				dir="auto"
			>
				<SafeText
					text={fact.text}
					marks={wordMarks(fact.text, words)}
					flat=" "
					links={false}
				/>
			</div>
		</a>
	);
}

/** Facts and Assistant chats that match, above the conversations. */
export function SearchExtras({
	facts,
	chats,
	projects,
	words,
}: {
	facts: FactRow[];
	chats: ChatHit[];
	projects: readonly MemoryProjectSummary[];
	words: string[];
}) {
	const [all, setAll] = useState(false);
	const projectName = (id: string | null) =>
		id === null
			? "No project"
			: (projects.find((p) => p.id === id)?.name ?? "");
	return (
		<>
			{facts.length > 0 ? (
				<>
					<p className="mm-count">{factCount(facts.length)}</p>
					<div className="card mm-hits mm-gap">
						{(all ? facts : facts.slice(0, SHOWN)).map((fact) => (
							<FactHit
								key={fact.id}
								fact={fact}
								project={projectName(fact.project)}
								words={words}
							/>
						))}
						{!all && facts.length > SHOWN ? (
							<button
								type="button"
								className="mm-more-btn"
								onClick={() => setAll(true)}
							>
								<Icon name="chevron-right" size="sm" />
								{plural(facts.length - SHOWN, "more fact")}
							</button>
						) : null}
					</div>
				</>
			) : null}
			{chats.length > 0 ? (
				<>
					<p className="mm-count">{plural(chats.length, "Assistant chat")}</p>
					<div className="card mm-hits mm-gap">
						{chats.map((chat) => (
							<a
								className="mm-hit"
								key={chat.chat}
								href={`/assistant/${chat.chat}`}
							>
								<div className="mm-hit-title">
									<bdi>{visible(chat.title)}</bdi>
								</div>
								<div className="mm-hit-h">
									<span className="mm-kind">
										<Icon name="sparkles" size="sm" />
										Assistant chat
									</span>
									<span className="mm-hit-time">
										{formatShortDate(chat.at)}
									</span>
								</div>
								<div className="mm-hit-t" dir="auto">
									<SafeText
										text={chat.best.text}
										marks={chat.best.marks}
										flat=" "
										links={false}
									/>
								</div>
							</a>
						))}
					</div>
				</>
			) : null}
		</>
	);
}
