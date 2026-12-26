import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { BannerLink } from "./draw-state";
import { useFactChange } from "./fact-actions";
import { LevelBadge } from "./fact-parts";
import { BACKGROUND_LINE, unconfirmed } from "./facts-model";
import { useFact } from "./queries";
import { visible } from "./safe-text";
import "./memory.css";
import "./facts.css";

// What the Assistant's screens show of Memory.

/** Above the Assistant's memory pane: the same list is kept in Memory. Nothing with Memory off. */
export function KeptInMemory() {
	if (!useFeatures()?.includes("memory")) return null;
	return (
		<Banner title="Kept in Memory">
			These are facts without a project. Facts about your projects are there
			too.
			<BannerLink href="/memory/facts">Open in Memory</BannerLink>
		</Banner>
	);
}

// neod's own two sentences for a fact it made now; "knew that already" is left out, or Undo would take an older fact
const MADE = /^(?:Remembered|Kept) \(fact ([A-Za-z0-9_-]+)\)[.,]/m;

/** The fact a `memory_remember` result made, or null. */
export function rememberedFact(output: unknown): string | null {
	const text = (output as { text?: unknown } | null | undefined)?.text;
	return (typeof text === "string" && MADE.exec(text)?.[1]) || null;
}

/** In a chat, after "remember this": what was kept, with a way back. */
export function RememberedCard({
	id,
	fallback,
}: {
	id: string;
	/** The plain tool line, when neod has no such fact. */
	fallback: ReactNode;
}) {
	const query = useFact(id);
	const { busy, run } = useFactChange();
	const fact = query.data?.fact;
	const replaced = query.data?.history.find((f) => f.id === fact?.replaces);
	// the tool said it made the fact: the card stands at once, and gives way only when neod has no such fact
	if (query.error) return <>{fallback}</>;
	return (
		<div className="mf-tool">
			<Icon name="check" size="sm" />
			<div>
				<b>Remembered in Memory</b> {fact ? <LevelBadge fact={fact} /> : null}
				{fact ? <p dir="auto">“{visible(fact.text)}”</p> : null}
				{fact && unconfirmed(fact) ? (
					<p className="t12 dim">{BACKGROUND_LINE}.</p>
				) : null}
				{replaced ? (
					<p className="t12 dim" dir="auto">
						In place of “{visible(replaced.text)}”
					</p>
				) : null}
				<div className="row g8 wrap-f">
					<a className="btn btn-sm" href={`/memory/facts/${id}`}>
						Open
					</a>
					<Button
						size="sm"
						disabled={busy}
						onClick={() =>
							void run(
								async () => {
									// what it took the place of stands again, then it goes: exactly what was there
									const back = fact?.replaces;
									if (back)
										await trpcClient.memory.facts.restore.mutate({ id: back });
									await trpcClient.memory.facts.delete.mutate({ ids: [id] });
								},
								{
									title: "Undone",
									sub: "neod forgot it again.",
								},
							)
						}
					>
						Undo
					</Button>
				</div>
			</div>
		</div>
	);
}
