import { Button } from "@/components/ui/button";
import { trpcClient } from "@/lib/trpc";
import { useFactChange } from "./fact-actions";
import { FactLink } from "./fact-parts";
import { useFacts } from "./queries";

/** The most the server lists or marks at once. */
const ALL_PAGE = 200;

/** The facts taken from one conversation. Nothing is shown while neod does not answer for facts. */
export function ConversationFacts({ session }: { session: string }) {
	const found = useFacts({ session }).data;
	const facts = found?.pages.flatMap((page) => page.facts);
	const total = found?.pages[0]?.total ?? facts?.length;
	const { busy, run } = useFactChange();
	if (!facts) return null;
	if (facts.length === 0)
		return (
			<div className="card card-b mm-gap">
				<p className="mm-p">No facts were taken from this conversation.</p>
			</div>
		);
	const open = facts.filter((fact) => fact.state !== "wrong");
	/** All of them, not only the ones shown. */
	const markAll = async () => {
		const ids: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await trpcClient.memory.facts.list.query({
				session,
				limit: ALL_PAGE,
				...(cursor ? { cursor } : {}),
			});
			ids.push(
				...page.facts.filter((f) => f.state !== "wrong").map((f) => f.id),
			);
			cursor = page.cursor;
		} while (cursor);
		for (let at = 0; at < ids.length; at += ALL_PAGE)
			await trpcClient.memory.facts.wrong.mutate({
				ids: ids.slice(at, at + ALL_PAGE),
			});
	};
	return (
		<section className="card mm-gap" aria-label="Facts from this conversation">
			<div className="card-h">
				<h2 className="card-title">
					Facts from this conversation <span className="dim">{total}</span>
				</h2>
				<Button
					size="sm"
					disabled={busy || open.length === 0}
					onClick={() =>
						void run(markAll, {
							title: "All facts from this conversation are marked wrong",
						})
					}
				>
					Mark all wrong
				</Button>
			</div>
			<div className="list">
				{facts.map((fact) => (
					<FactLink key={fact.id} fact={fact} meta={false} />
				))}
			</div>
		</section>
	);
}
