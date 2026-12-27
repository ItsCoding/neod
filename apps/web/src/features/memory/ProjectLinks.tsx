import { Switch } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { plural } from "./model";
import { visible } from "./safe-text";
import { useLinkChange, useProjectLinks } from "./topics-api";
import "./topics.css";

/** A project's connections: the switch "Keep to itself" and its topics. */
export function ProjectConnections({ project }: { project: string }) {
	const data = useProjectLinks(project).data;
	const { busy, run } = useLinkChange();
	const retryAfterConfirm = useRetryAfterConfirm();
	if (!data) return null;
	const { apart, topics } = data;
	const set = (next: boolean) =>
		void run(
			() =>
				retryAfterConfirm(() =>
					trpcClient.memory.projects.keepApart.mutate({
						project,
						apart: next,
					}),
				),
			next ? "Kept to itself" : "Linked with your other projects",
		);
	return (
		<section className="card" aria-label="Connections">
			<div className="card-h">
				<h2 className="card-title">Connections</h2>
			</div>
			<div className="card-b">
				<Switch
					label="Keep to itself"
					desc="Nothing of it is linked, compared or told to another project. Agent files you share from this project still go to the computers you allowed."
					checked={apart}
					disabled={busy}
					onChange={(event) => set(event.target.checked)}
				/>
				{topics.length === 0 ? null : (
					<>
						<p className="mm-p">
							{apart
								? `Its ${plural(topics.length, "topic")} ${topics.length === 1 ? "is its" : "are its"} own. No other project sees ${topics.length === 1 ? "it" : "them"}.`
								: `It is on ${plural(topics.length, "topic")}.`}
						</p>
						<div className="row g8 wrap-f">
							{topics.map((topic) => (
								<a
									className="chip"
									key={topic.id}
									href={`/memory/topics/${topic.id}`}
								>
									{visible(topic.name)}
									{topic.others > 0 ? <em>+{topic.others}</em> : null}
								</a>
							))}
						</div>
					</>
				)}
			</div>
		</section>
	);
}
