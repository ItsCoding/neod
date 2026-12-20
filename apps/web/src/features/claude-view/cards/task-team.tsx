import { text } from "./fields";
import { type CardSpec, registerCard } from "./registry";

// Claude Code's task list and team tools (TaskCreate, TaskUpdate, TaskList, TaskGet, TeamCreate, TeamDelete). Every name, subject
// and description is the model's text: shown as text, never as markup.

const failed = (item: { result?: { isError: boolean } }) =>
	item.result?.isError === true;

/** A task id from the input: Claude Code writes it as a string, a number is accepted. */
function taskId(input: unknown): string | undefined {
	const value = text(input, "taskId");
	if (value !== undefined) return value;
	const raw = (input as { taskId?: unknown } | null | undefined)?.taskId;
	return typeof raw === "number" && Number.isFinite(raw)
		? String(raw)
		: undefined;
}

const taskCreate: CardSpec = {
	verb: "Task",
	icon: "plus",
	fits: (item) => text(item.input, "subject") !== undefined,
	target: (item) => text(item.input, "subject") ?? "",
	result(item) {
		if (failed(item)) return null;
		const id = item.result?.view?.task?.id;
		return id ? `#${id}` : null;
	},
	Body({ item }) {
		const description = text(item.input, "description");
		return description ? <div className="cv-cap">{description}</div> : null;
	},
};

const taskUpdate: CardSpec = {
	verb: "Task",
	icon: "check-circle",
	fits: (item) => taskId(item.input) !== undefined,
	target: (item) => `#${taskId(item.input) ?? ""}`,
	result(item) {
		if (failed(item)) return null;
		const view = item.result?.view;
		const status = text(item.input, "status") ?? view?.statusChange?.to;
		if (status) return `→ ${status}`;
		const fields = view?.updatedFields;
		return fields && fields.length > 0 ? fields.join(", ") : null;
	},
	Body({ item }) {
		const owner = text(item.input, "owner");
		const subject = text(item.input, "subject");
		const fields = item.result?.view?.updatedFields ?? [];
		if (!owner && !subject && fields.length === 0) return null;
		return (
			<div className="cv-badges">
				{subject ? <span className="cv-badge">{subject}</span> : null}
				{owner ? <span className="cv-chip">{`owner ${owner}`}</span> : null}
				{fields.map((field) => (
					<span key={field} className="cv-badge">
						{field}
					</span>
				))}
			</div>
		);
	},
};

const taskList: CardSpec = {
	verb: "Tasks",
	icon: "list",
	slim: true,
	target: () => "list",
	result: () => null,
	Body: () => null,
};

const taskGet: CardSpec = {
	verb: "Task",
	icon: "list",
	slim: true,
	target: (item) => (taskId(item.input) ? `#${taskId(item.input)}` : ""),
	result: () => null,
	Body: () => null,
};

const teamCreate: CardSpec = {
	verb: "Team",
	icon: "network",
	slim: true,
	target: (item) =>
		text(item.input, "team_name") ?? item.result?.view?.teamName ?? "",
	result: () => null,
	Body: () => null,
};

const teamDelete: CardSpec = {
	verb: "Delete team",
	icon: "network",
	slim: true,
	target: (item) => item.result?.view?.teamName ?? "",
	result: () => null,
	Body: () => null,
};

registerCard(["TaskCreate"], taskCreate);
registerCard(["TaskUpdate"], taskUpdate);
registerCard(["TaskList"], taskList);
registerCard(["TaskGet"], taskGet);
registerCard(["TeamCreate"], teamCreate);
registerCard(["TeamDelete"], teamDelete);
