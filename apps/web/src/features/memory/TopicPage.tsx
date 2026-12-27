import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { errorText, neoCode } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { FactLink } from "./fact-parts";
import { setFactsView } from "./facts-store";
import { MemoryFrame } from "./MemoryFrame";
import { plural } from "./model";
import { visible } from "./safe-text";
import { useLinkChange, useTopic, useTopics } from "./topics-api";
import "./topics.css";

const back = { label: "Topics", href: "/memory/topics" };

export function TopicPage({ id }: { id: string }) {
	const query = useTopic(id);
	const others = useTopics().data?.topics ?? [];
	const { busy, run } = useLinkChange();
	const go = useGo();
	const [open, setOpen] = useState<"rename" | "merge">();
	const [value, setValue] = useState("");
	const data = query.data;

	if (!data || data.topic.id !== id) {
		return (
			<MemoryFrame section="topics" title="Topic" back={back}>
				{neoCode(query.error) === "NOT_FOUND" ? (
					<Empty
						icon="search-x"
						title="This topic is gone"
						text="No current fact is on it any more."
					/>
				) : query.error ? (
					<Banner kind="error" title="The topic cannot be read">
						{errorText(query.error)}
					</Banner>
				) : (
					<Skeleton kind="rows" />
				)}
			</MemoryFrame>
		);
	}

	const { topic, facts, faded, joined } = data;
	const projects = topic.projects.filter((p) => p.project !== null);
	const nameOf = (project: string | null) =>
		project === null
			? "No project"
			: (topic.projects.find((p) => p.project === project)?.name ??
				"A project");
	const groups = [...new Set(facts.map((f) => f.project))];
	const close = () => {
		setOpen(undefined);
		setValue("");
	};
	const rename = async () => {
		const ok = await run(
			() => trpcClient.memory.topics.rename.mutate({ id, name: value }),
			"Renamed",
		);
		if (ok) close();
	};
	const merge = async () => {
		const ok = await run(
			() => trpcClient.memory.topics.merge.mutate({ id, into: value }),
			"Merged",
		);
		if (ok) go(`/memory/topics/${value}`);
	};

	return (
		<MemoryFrame
			section="topics"
			title={visible(topic.name)}
			subtitle={
				projects.length > 1
					? `In ${plural(projects.length, "project")}`
					: "In one project"
			}
			back={back}
			narrow
		>
			<div className="row g8 wrap-f mm-gap">
				<Button size="sm" onClick={() => setOpen("rename")}>
					Rename…
				</Button>
				<Button size="sm" onClick={() => setOpen("merge")}>
					Merge into…
				</Button>
				<Button
					size="sm"
					disabled={busy}
					onClick={() =>
						void run(
							() =>
								trpcClient.memory.topics.hide.mutate({
									id,
									hidden: !topic.hidden,
								}),
							topic.hidden ? "Shown again" : "Hidden",
						)
					}
				>
					{topic.hidden ? "Show again" : "Hide"}
				</Button>
				{topic.hidden ? <Badge kind="neutral">Hidden</Badge> : null}
			</div>
			{joined.length > 0 ? (
				<p className="mm-p mm-gap">
					Also holds{" "}
					{joined.map((other) => (
						<Button
							key={other.id}
							size="sm"
							disabled={busy}
							onClick={() =>
								void run(
									() =>
										trpcClient.memory.topics.unmerge.mutate({ id: other.id }),
									"Separate again",
								)
							}
						>
							Separate “{visible(other.name)}”
						</Button>
					))}
				</p>
			) : null}
			<section className="card mm-gap" aria-label="Where it is used">
				<div className="card-h">
					<h2 className="card-title">Where it is used</h2>
				</div>
				<div className="card-b">
					<div className="row g8 wrap-f">
						{projects.map((p) => (
							<a
								key={p.project}
								className="chip"
								href={`/memory/projects/${p.project}`}
							>
								{visible(p.name ?? "A project")} <em>{p.facts}</em>
							</a>
						))}
					</div>
					<p className="t12 dim mt8">
						A project kept to itself never appears here with another.
					</p>
				</div>
			</section>
			<div className="stack-16">
				{groups.map((project) => (
					<section
						className="card"
						key={project ?? "none"}
						aria-label={nameOf(project)}
					>
						<div className="card-h">
							<h2 className="card-title">{visible(nameOf(project))}</h2>
						</div>
						<div className="list">
							{facts
								.filter((f) => f.project === project)
								.map((fact) => (
									<FactLink key={fact.id} fact={fact} />
								))}
						</div>
					</section>
				))}
				{faded > 0 ? (
					<p className="mm-p">
						<a
							className="btn btn-link"
							href="/memory/facts"
							onClick={() => setFactsView({ state: "faded" })}
						>
							{plural(faded, "faded fact")}
						</a>
					</p>
				) : null}
			</div>

			{open ? (
				<Dialog
					open
					onOpenChange={(next) => !next && !busy && close()}
					title={open === "rename" ? "Rename the topic" : "Merge into another"}
					size="sm"
					footer={
						<>
							<Button onClick={close} disabled={busy}>
								Cancel
							</Button>
							<Button
								variant="primary"
								loading={busy}
								disabled={value.trim() === ""}
								onClick={() => void (open === "rename" ? rename() : merge())}
							>
								{open === "rename" ? "Rename" : "Merge"}
							</Button>
						</>
					}
				>
					{open === "rename" ? (
						<label className="mt-field">
							New name
							<input
								className="control"
								maxLength={32}
								value={value}
								onChange={(event) => setValue(event.target.value)}
							/>
						</label>
					) : (
						<label className="mt-field">
							Merge “{visible(topic.name)}” into
							<select
								className="control"
								value={value}
								onChange={(event) => setValue(event.target.value)}
							>
								<option value="">Choose a topic</option>
								{others
									.filter((t) => t.id !== id && !t.hidden)
									.map((t) => (
										<option key={t.id} value={t.id}>
											{visible(t.name)}
										</option>
									))}
							</select>
						</label>
					)}
					<p className="t12 dim mt8">
						{open === "merge"
							? "The facts stay as they are. You can separate the two again."
							: "One to three words of plain text."}
					</p>
				</Dialog>
			) : null}
		</MemoryFrame>
	);
}
