import type { TodoItem } from "@neo/server";

/** A checklist of tasks (a TodoWrite, a lane's todos); the task in progress shows its active form. Text only. */
export function TodoChecklist({ todos }: { todos: TodoItem[] }) {
	return (
		<ul className="cv-todos">
			{todos.map((todo, i) => {
				const doing = todo.status === "in_progress";
				return (
					// biome-ignore lint/suspicious/noArrayIndexKey: static list
					<li key={i} className={doing ? "is-doing" : undefined}>
						<input
							type="checkbox"
							disabled
							checked={todo.status === "completed"}
							readOnly
							aria-label={todo.content}
						/>
						<span>
							{doing ? (todo.activeForm ?? todo.content) : todo.content}
						</span>
					</li>
				);
			})}
		</ul>
	);
}
