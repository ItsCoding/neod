import type { MemoryCheckItem, MemoryCheckKind } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/lib/errors";
import { formatDate } from "@/lib/format";
import { trpcClient } from "@/lib/trpc";
import { MemoryFrame } from "./MemoryFrame";
import { plural } from "./model";
import { memoryKeys, useProjects } from "./queries";
import { visible } from "./safe-text";
import { useCheckList, useWritingSettings } from "./writing-queries";

// "Weekly check": what there is to look at, each with its answers. Every name and sentence is content, drawn as text.
// An answer that changes a fact can be taken back on the fact's page.

const KIND: Record<MemoryCheckKind, string> = {
	"page-vs-own": "Page and fact disagree",
	"facts-disagree": "Two facts disagree",
	"not-confirmed": "Long not confirmed",
	"few-links": "Page with few links",
	"source-gone": "Source is gone",
	"drops-held": "Nothing was taken out",
};

interface Answer {
	label: string;
	primary?: boolean;
	run: () => void;
}

interface Card {
	title: string;
	text: ReactNode;
	answers: Answer[];
}

function useCard() {
	const go = useGo();
	const toast = useToast();
	const queryClient = useQueryClient();
	const projects = useProjects().data;
	const [busy, setBusy] = useState<string | null>(null);

	const answer = async (id: string, what: () => Promise<unknown>) => {
		setBusy(id);
		try {
			await what();
			toast("Answered", { kind: "success" });
		} catch (cause) {
			toast(errorText(cause), { kind: "error" });
		} finally {
			setBusy(null);
			void queryClient.invalidateQueries({ queryKey: memoryKeys.all });
		}
	};
	const nameOf = (project: string | null | undefined) =>
		visible(
			(project && projects?.find((p) => p.id === project)?.name) || "A project",
		);
	const quoted = (text: string) => `“${visible(text)}”`;

	const cardOf = (item: MemoryCheckItem): Card => {
		const { page, facts } = item;
		const [first, second] = facts;
		const project = nameOf(item.project ?? first?.project);
		const title = page ? visible(page.title ?? "Untitled") : project;
		const open: Answer[] = page
			? [{ label: "Open the page", run: () => go(`/notes/${page.noteId}`) }]
			: [];
		const leave: Answer = {
			label: "Leave it",
			run: () =>
				void answer(item.id, () =>
					trpcClient.memory.check.dismiss.mutate({ id: item.id }),
				),
		};
		const confirm = (id: string) =>
			void answer(item.id, () =>
				trpcClient.memory.facts.confirm.mutate({ id }),
			);
		const wrong = (id: string) =>
			void answer(item.id, () =>
				trpcClient.memory.facts.wrong.mutate({ ids: [id] }),
			);
		const see = (label: string, id: string): Answer => ({
			label,
			run: () => go(`/memory/facts/${id}`),
		});

		switch (item.kind) {
			case "page-vs-own":
				return {
					title,
					// the full stop is the sentence around the quote
					text: `${first ? `A newer fact says ${quoted((first.title ?? first.text).replace(/\.$/, ""))}. ` : ""}neod did not change your sentence.`,
					answers: [
						...open,
						{
							label: "My sentence is right",
							run: () =>
								void answer(item.id, () =>
									trpcClient.memory.check.right.mutate({ id: item.id }),
								),
						},
					],
				};
			case "facts-disagree":
				return {
					title: project,
					text:
						first && second
							? `${quoted(second.title ?? second.text)} (${formatDate(second.happenedAt)}) and ${quoted(first.title ?? first.text)} (${formatDate(first.happenedAt)}). Which one is right?`
							: "Two facts say different things.",
					answers: first
						? [
								{
									label: "The newer one",
									primary: true,
									run: () => confirm(first.id),
								},
								{ label: "The older one", run: () => wrong(first.id) },
								see("See both", first.id),
							]
						: [leave],
				};
			case "not-confirmed":
				return {
					title: project,
					text: first
						? `${quoted(first.title ?? first.text)} From ${formatDate(first.happenedAt)}.`
						: "A fact you never confirmed.",
					answers: first
						? [
								{
									label: "Still true",
									primary: true,
									run: () => confirm(first.id),
								},
								{ label: "Not true any more", run: () => wrong(first.id) },
								see("See the fact", first.id),
							]
						: [leave],
				};
			case "few-links":
				return {
					title,
					text: "No other page links here, and it links to none.",
					answers: [...open, leave],
				};
			case "source-gone":
				return {
					title,
					text: `${item.paragraph ? `${quoted(item.paragraph.text)} ` : ""}The conversations behind it are no longer kept.`,
					answers: [...open, leave],
				};
			case "drops-held":
				return {
					title: project,
					text: `The night wanted to take out ${plural(item.count ?? 0, "paragraph")} neod wrote about ${project}, more than half of them. Nothing was taken out.`,
					answers: [...open, { ...leave, label: "Keep them" }],
				};
		}
	};
	return { cardOf, busy };
}

function Items({ items }: { items: MemoryCheckItem[] }) {
	const { cardOf, busy } = useCard();
	return (
		<ul className="mm-checks">
			{items.map((item) => {
				const card = cardOf(item);
				return (
					<li key={item.id} className="card">
						<div className="card-b">
							<p className="mm-check-k">
								<Icon name="alert-triangle" size="sm" />
								{KIND[item.kind]}
							</p>
							<h2 dir="auto">{card.title}</h2>
							<p className="mm-p" dir="auto">
								{card.text}
							</p>
							<div className="row g8 wrap-f mt12">
								{card.answers.map((a) => (
									<Button
										key={a.label}
										size="sm"
										variant={a.primary ? "primary" : undefined}
										disabled={busy === item.id}
										onClick={a.run}
									>
										{a.label}
									</Button>
								))}
							</div>
						</div>
					</li>
				);
			})}
		</ul>
	);
}

export function CheckPage() {
	const list = useCheckList();
	const settings = useWritingSettings().data;
	const go = useGo();
	return (
		<MemoryFrame
			section="check"
			title="Weekly check"
			subtitle="On Mondays neod looks over its pages and your facts. It asks no model and costs nothing."
			narrow
		>
			{settings && !settings.on ? (
				<div className="mm-gap">
					<Banner title="Page writing is off">
						The weekly check runs while page writing is on.
					</Banner>
				</div>
			) : null}
			{list.data ? (
				list.data.length === 0 ? (
					<Empty
						icon="check-circle"
						title="Nothing to check"
						text="What neod is not sure about shows up here."
						actions={
							<Button onClick={() => go("/memory/writing")}>
								Page writing
							</Button>
						}
					/>
				) : (
					<Items items={list.data} />
				)
			) : list.error ? (
				<Banner kind="error" title="The check could not be read">
					{errorText(list.error)}
				</Banner>
			) : (
				<Skeleton />
			)}
		</MemoryFrame>
	);
}
