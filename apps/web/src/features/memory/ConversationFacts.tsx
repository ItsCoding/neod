import { Button } from "@/components/ui/button";
import { trpcClient } from "@/lib/trpc";
import { useFactChange } from "./fact-actions";
import { FactLink } from "./fact-parts";
import { useFacts } from "./queries";

/** The facts taken from one conversation. Nothing is shown while neod does not answer for facts. */
export function ConversationFacts({ session }: { session: string }) {
	const facts = useFacts({ session }).data?.pages.flatMap((page) => page.facts);
	const { busy, run } = useFactChange();
	if (!facts) return null;
	if (facts.length === 0)
		return (
			<div className="card card-b mm-gap">
				<p className="mm-p">No facts were taken from this conversation.</p>
			</div>
		);
	const open = facts.filter((fact) => fact.state !== "wrong");
	return (
		<section className="card mm-gap" aria-label="Facts from this conversation">
			<div className="card-h">
				<h2 className="card-title">
					Facts from this conversation{" "}
					<span className="dim">{facts.length}</span>
				</h2>
				<Button
					size="sm"
					disabled={busy || open.length === 0}
					onClick={() =>
						void run(
							() =>
								trpcClient.memory.facts.wrong.mutate({
									ids: open.map((f) => f.id),
								}),
							{ title: "All facts from this conversation are marked wrong" },
						)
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
