import { useState } from "react";
import { Icon } from "@/components/icons";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { useWideLayout } from "@/features/native/app-host";
import { ago } from "@/lib/ago";
import { errorText } from "@/lib/errors";
import { AddComputerDialog } from "./AddComputerDialog";
import { MemoryFrame } from "./MemoryFrame";
import {
	ANSWERS,
	folderOf,
	isNameOnly,
	memorySize,
	plural,
	summarize,
	waits,
} from "./model";
import { useSpent30 } from "./ProjectNumbers";
import { useNames, useProjects } from "./queries";
import { visible } from "./safe-text";
import { tokensText } from "./timeline-model";

const SUBTITLE = "What neod may remember, per project.";

export function ProjectsPage() {
	const query = useProjects();
	const names = useNames();
	const wide = useWideLayout();
	const go = useGo();
	const spent = useSpent30().data;
	const tokens = (id: string) => {
		const row = spent?.rows.find((r) => r.key === id);
		return row ? tokensText(row.tokens) : "—";
	};
	const [adding, setAdding] = useState(false);
	const list = query.data;
	const waiting = list?.filter(waits) ?? [];
	const first = waiting[0];

	let body: React.ReactNode;
	if (!list)
		body = query.error ? (
			<Banner kind="error" title="Memory cannot be read">
				{errorText(query.error)}
			</Banner>
		) : (
			<Skeleton kind="rows" />
		);
	else if (list.length === 0)
		body = (
			<div className="card">
				<Empty
					icon="folder"
					title="No projects yet"
					text="A project appears here when Claude Code asks about it on one of your computers."
					actions={
						<Button icon="plus" onClick={() => setAdding(true)}>
							Add a computer
						</Button>
					}
				/>
			</div>
		);
	else {
		const now = Date.now();
		const rows = list.map((project) => {
			const summary = summarize(project, names);
			const nameOnly = isNameOnly(project);
			return {
				project,
				summary,
				nameOnly,
				href: `/memory/projects/${project.id}`,
				last:
					project.lastAt === null
						? nameOnly
							? "Nothing sent"
							: "Nothing stored"
						: ago(project.lastAt, now),
			};
		});
		body = wide ? (
			<div className="card mm-tblcard">
				<table className="tbl">
					<thead>
						<tr>
							<th>Name</th>
							<th>Answer</th>
							<th className="mm-col-c">Computers</th>
							<th className="r">Sessions</th>
							<th className="r mm-col-c">Tokens, 30 days</th>
							<th className="r">Size</th>
							<th className="r">Last delivery</th>
						</tr>
					</thead>
					<tbody>
						{rows.map(({ project, summary, nameOnly, href, last }) => (
							// biome-ignore lint/a11y/useKeyWithClickEvents: the link in the first cell is the keyboard way
							<tr
								key={project.id}
								data-href={href}
								onClick={(event) => {
									if (!(event.target as Element).closest("a")) go(href);
								}}
							>
								<td>
									<a className="row-link" href={href}>
										<span className="name-2">
											<b>
												<bdi>{visible(project.name)}</bdi>
											</b>
											<span className={nameOnly ? undefined : "mono"}>
												{nameOnly
													? "Only the name is known"
													: visible(
															folderOf(project) ?? project.repository ?? "",
														)}
											</span>
										</span>
									</a>
								</td>
								<td>
									<div className="mm-ans">
										<Badge kind={ANSWERS[summary.main].badge}>
											{ANSWERS[summary.main].label}
										</Badge>
										{summary.note ? <small>{summary.note}</small> : null}
									</div>
								</td>
								<td className="mm-col-c t12 muted">
									{summary.computers.join(", ")}
								</td>
								<td className="r num">{project.sessions || "—"}</td>
								<td className="r num mm-col-c">{tokens(project.id)}</td>
								<td className="r num">
									{project.bytes ? memorySize(project.bytes) : "—"}
								</td>
								<td className="r t12 muted nowrap">{nameOnly ? "—" : last}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		) : (
			<div className="card">
				{rows.map(({ project, summary, nameOnly, href, last }) => (
					<a className="lrow is-link mm-prow" href={href} key={project.id}>
						<div className="name-2">
							<b>
								<bdi>{visible(project.name)}</bdi>
							</b>
							<span>{summary.computers.join(", ")}</span>
							<span>
								{project.sessions
									? `${plural(project.sessions, "session")} · ${memorySize(project.bytes)} · ${last}`
									: nameOnly
										? "Only the name is known"
										: "Nothing stored"}
							</span>
						</div>
						<div className="lrow-trail">
							<Badge kind={ANSWERS[summary.main].badge}>
								{summary.main === "waiting"
									? "Waiting"
									: ANSWERS[summary.main].label}
							</Badge>
							<Icon name="chevron-right" size="sm" />
						</div>
					</a>
				))}
			</div>
		);
	}

	return (
		<MemoryFrame
			section="projects"
			title="Projects"
			subtitle={SUBTITLE}
			phoneSubtitle={SUBTITLE}
		>
			{first ? (
				<div className="mm-gap">
					<Banner
						kind="warn"
						title={`${plural(waiting.length, "project is", "projects are")} waiting for your answer`}
					>
						Until you answer, neod only knows the folder’s name.
						<span className="mm-banner-acts">
							<a className="btn btn-sm" href={`/memory/projects/${first.id}`}>
								Answer for {visible(first.name)}
							</a>
						</span>
					</Banner>
				</div>
			) : null}
			{body}
			{adding ? <AddComputerDialog onClose={() => setAdding(false)} /> : null}
		</MemoryFrame>
	);
}
