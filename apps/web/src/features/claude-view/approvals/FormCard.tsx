import type { ApprovalView, FormField } from "@neo/server";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useKeepMounted } from "@/lib/window";
import { CardText } from "./CardText";
import { Countdown } from "./Countdown";
import { answerButton, useAnswerLock } from "./context";
import { EndedNote } from "./PermissionCard";
import { ShownInline, ShownText } from "./ShownText";
import type { AnswerParts } from "./useApprovals";

type Value = string | boolean;
type Content = Record<string, string | number | boolean>;

/** The typed value of a field, or `undefined` when it is empty, or `null` when it is not valid for the field. */
export function typedValue(
	field: FormField,
	raw: Value | undefined,
): string | number | boolean | undefined | null {
	if (field.type === "boolean") return raw === true;
	const text = typeof raw === "string" ? raw : "";
	if (text.trim() === "") return undefined;
	if (field.type === "number" || field.type === "integer") {
		const number = Number(text);
		if (!Number.isFinite(number)) return null;
		if (field.type === "integer" && !Number.isInteger(number)) return null;
		if (field.min !== undefined && number < field.min) return null;
		if (field.max !== undefined && number > field.max) return null;
		return number;
	}
	if (field.type === "enum") return field.options?.includes(text) ? text : null;
	if (field.maxLength !== undefined && text.length > field.maxLength)
		return null;
	return text.length > 2_000 ? null : text;
}

/** An MCP server's form: one input per field. Send is off while a required field is empty or any value is not valid. */
export function FormCard({
	view,
	now,
	onAnswer,
	onShowTerminal,
}: {
	view: ApprovalView;
	now: number;
	onAnswer(view: ApprovalView, parts: AnswerParts): Promise<void>;
	onShowTerminal(): void;
}) {
	const [values, setValues] = useState<Record<string, Value>>({});
	const [sending, setBusy] = useState(false);
	// disabled while a send is under way, and for a moment after the cards moved (the dock says so)
	const locked = useAnswerLock();
	const busy = sending || locked;
	// the typed values are in this card only
	useKeepMounted(
		view.state === "pending" &&
			now < view.deadline &&
			Object.keys(values).length > 0,
	);
	if (view.display.type !== "form") return null;
	const { server, message, fields } = view.display;
	const open = view.state === "pending" && now < view.deadline;
	const content: Content = {};
	let ready = true;
	for (const field of fields) {
		const typed = typedValue(field, values[field.name]);
		if (typed === null || (typed === undefined && field.required))
			ready = false;
		else if (typed !== undefined) content[field.name] = typed;
	}
	const send = async (parts: AnswerParts) => {
		setBusy(true);
		try {
			await onAnswer(view, parts);
		} finally {
			setBusy(false);
		}
	};
	const set = (name: string, value: Value) =>
		setValues((all) => ({ ...all, [name]: value }));
	return (
		<section
			className={`cv-approval${open ? "" : " is-ended"}`}
			aria-label={`Form from ${server}`}
		>
			<header className="cv-approval-head">
				<b>{`${server} asks:`}</b>
			</header>
			<CardText>
				<ShownText value={message} />
				{open
					? fields.map((field) => {
							const id = `cv-f-${view.id}-${field.name}`;
							const label = field.title ? (
								<ShownInline value={field.title} />
							) : (
								field.name
							);
							return (
								<div key={field.name} className="cv-field">
									<label htmlFor={id}>
										{label}
										{field.required ? <span aria-hidden="true"> *</span> : null}
									</label>
									{field.type === "boolean" ? (
										<input
											id={id}
											type="checkbox"
											checked={values[field.name] === true}
											onChange={(e) => set(field.name, e.target.checked)}
										/>
									) : field.type === "enum" ? (
										<select
											id={id}
											className="input"
											required={field.required}
											value={(values[field.name] as string | undefined) ?? ""}
											onChange={(e) => set(field.name, e.target.value)}
										>
											<option value="">Choose…</option>
											{(field.options ?? []).map((option) => (
												<option key={option} value={option}>
													{option}
												</option>
											))}
										</select>
									) : (
										<input
											id={id}
											className="input"
											type={
												field.type === "number" || field.type === "integer"
													? "number"
													: "text"
											}
											required={field.required}
											{...(field.min !== undefined ? { min: field.min } : {})}
											{...(field.max !== undefined ? { max: field.max } : {})}
											{...(field.maxLength !== undefined
												? { maxLength: field.maxLength }
												: {})}
											{...(field.type === "integer" ? { step: 1 } : {})}
											value={(values[field.name] as string | undefined) ?? ""}
											onChange={(e) => set(field.name, e.target.value)}
										/>
									)}
									{field.description ? (
										<div className="cv-cap">
											<ShownInline value={field.description} />
										</div>
									) : null}
								</div>
							);
						})
					: null}
			</CardText>
			{open ? (
				<div className="cv-approval-actions">
					<Button
						size="sm"
						variant="primary"
						{...answerButton(
							busy,
							() => void send({ verdict: "allow", content }),
							!ready,
						)}
					>
						Send
					</Button>
					<Button
						size="sm"
						variant="secondary"
						{...answerButton(busy, () => void send({ verdict: "deny" }))}
					>
						Decline
					</Button>
					<Countdown deadline={view.deadline} now={now} />
				</div>
			) : (
				<EndedNote view={view} onShowTerminal={onShowTerminal} />
			)}
		</section>
	);
}
