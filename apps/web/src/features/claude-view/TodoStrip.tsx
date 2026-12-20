import type { CrewState, SessionSummary, TaskItem } from "@neo/server";
import { useState } from "react";
import { TodoChecklist } from "./Todos";

/** A task is blocked while any task it waits for is not completed. An id that is not in the list does not block. */
export function isBlocked(task: TaskItem, tasks: TaskItem[]): boolean {
	return task.blockedBy.some((id) =>
		tasks.some((other) => other.id === id && other.status !== "completed"),
	);
}

/**
 * The task list of the session in one line, and the list when opened. The team's task files first (they carry owners and
 * blocking), else the lead's own todo list; nothing when both are empty.
 */
export function TodoStrip({
	crew,
	summary,
}: {
	crew: CrewState | null;
	summary: SessionSummary | null;
}) {
	const [open, setOpen] = useState(false);
	const tasks = crew?.tasks ?? [];
	const todos = summary?.todos.main ?? [];
	if (tasks.length === 0 && todos.length === 0) return null;
	const fromTasks = tasks.length > 0;
	const total = fromTasks ? tasks.length : todos.length;
	const done = fromTasks
		? tasks.filter((t) => t.status === "completed").length
		: todos.filter((t) => t.status === "completed").length;
	const doing = fromTasks
		? tasks.find((t) => t.status === "in_progress")
		: todos.find((t) => t.status === "in_progress");
	const now = doing
		? (doing.activeForm ?? ("subject" in doing ? doing.subject : doing.content))
		: undefined;
	return (
		<div className="cv-tasks">
			<button
				type="button"
				className="cv-tasks-line"
				aria-expanded={open}
				onClick={() => setOpen((value) => !value)}
			>
				<b>{`Tasks: ${done} of ${total} done`}</b>
				{now ? <span className="cv-meta">{`· now: ${now}`}</span> : null}
			</button>
			{open ? (
				fromTasks ? (
					<ul className="cv-todos">
						{tasks.map((task) => (
							<li
								key={task.id}
								className={
									task.status === "in_progress" ? "is-doing" : undefined
								}
							>
								<input
									type="checkbox"
									disabled
									checked={task.status === "completed"}
									readOnly
									aria-label={task.subject}
								/>
								<span>{task.subject}</span>
								{task.owner ? (
									<span className="cv-chip">{task.owner}</span>
								) : null}
								{isBlocked(task, tasks) ? (
									<span className="cv-chip is-bad">blocked</span>
								) : null}
							</li>
						))}
					</ul>
				) : (
					<TodoChecklist todos={todos} />
				)
			) : null}
		</div>
	);
}
