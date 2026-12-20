import { PlanBody } from "../approvals/PlanBody";
import { list, text } from "./fields";
import { type CardSpec, registerCard } from "./registry";

type Rec = Record<string, unknown>;
const records = (value: unknown[] | undefined): Rec[] =>
	(value ?? []).filter(
		(entry): entry is Rec =>
			typeof entry === "object" && entry !== null && !Array.isArray(entry),
	);

// AskUserQuestion ---------------------------------------------------------------------------------------------------

const answered = (answers: Record<string, string> | undefined) =>
	answers !== undefined && Object.keys(answers).length > 0;

const ask: CardSpec = {
	verb: "Question",
	icon: "message-square",
	fits: (item) => list(item.input, "questions") !== undefined,
	target: (item) =>
		text(records(list(item.input, "questions"))[0], "header") ?? "",
	pending: (_item, live) => (live ? "waiting for you" : null),
	result(item) {
		if (item.result?.isError) return null;
		return answered(item.result?.view?.answers)
			? "answered"
			: "waiting for you";
	},
	Body({ item }) {
		const answers = item.result?.view?.answers;
		return (
			<>
				{records(list(item.input, "questions")).map((question, q) => {
					const prompt = text(question, "question") ?? "";
					// A multi-select answer is the labels joined by a comma.
					const chosen = new Set((answers?.[prompt] ?? "").split(", "));
					return (
						// biome-ignore lint/suspicious/noArrayIndexKey: static list
						<div key={q} className="cv-ask">
							<div>{prompt}</div>
							<div className="cv-badges">
								{records(list(question, "options")).map((option, o) => {
									const label = text(option, "label") ?? "";
									const on = chosen.has(label);
									return (
										<button
											// biome-ignore lint/suspicious/noArrayIndexKey: static list
											key={o}
											type="button"
											className={`cv-opt${on ? " is-on" : ""}`}
											disabled
											aria-pressed={on}
											title={text(option, "description")}
										>
											{label}
										</button>
									);
								})}
							</div>
						</div>
					);
				})}
				{answered(answers) ? null : (
					<div className="cv-cap">Answer in the terminal</div>
				)}
			</>
		);
	},
};

// TodoWrite ---------------------------------------------------------------------------------------------------------

interface Todo {
	content: string;
	status: string;
	activeForm?: string;
}

function todosOf(input: unknown): Todo[] {
	return records(list(input, "todos")).map((todo) => ({
		content: text(todo, "content") ?? "",
		status: text(todo, "status") ?? "pending",
		activeForm: text(todo, "activeForm"),
	}));
}

const todoWrite: CardSpec = {
	verb: "Todos",
	icon: "list",
	fits: (item) => list(item.input, "todos") !== undefined,
	target(item) {
		const count = todosOf(item.input).length;
		return `${count} ${count === 1 ? "task" : "tasks"}`;
	},
	result(item) {
		if (item.result?.isError) return null;
		const todos = todosOf(item.input);
		return `${todos.filter((todo) => todo.status === "completed").length} of ${todos.length} done`;
	},
	Body({ item }) {
		return (
			<ul className="cv-todos">
				{todosOf(item.input).map((todo, i) => {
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
	},
};

// ExitPlanMode ------------------------------------------------------------------------------------------------------

const exitPlan: CardSpec = {
	verb: "Plan",
	icon: "notebook",
	fits: (item) => text(item.input, "plan") !== undefined,
	target: () => "plan",
	result(item) {
		return item.result?.isError ||
			item.result?.permission?.decision === "reject"
			? "denied"
			: null;
	},
	Body({ item }) {
		return (
			<div className="cv-plan">
				<PlanBody plan={text(item.input, "plan") ?? ""} />
			</div>
		);
	},
};

registerCard(["AskUserQuestion"], ask);
registerCard(["TodoWrite"], todoWrite);
registerCard(["ExitPlanMode"], exitPlan);
