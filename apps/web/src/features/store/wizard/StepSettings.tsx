import type { CatalogField } from "@neo/shared";
import { Button } from "@/components/ui/button";
import { Checkbox, Field, Input } from "@/components/ui/fields";
import { nameError } from "./validate";
import type { StepProps } from "./Wizard";

function ValueField({
	field,
	state,
	update,
}: { field: CatalogField } & Pick<StepProps, "state" | "update">) {
	const id = `sto-field-${field.key}`;
	const options =
		field.options ??
		(field.format === "boolean"
			? ["true", "false"].map((value) => ({ value, label: value }))
			: undefined);
	const value = state.values[field.key] ?? "";
	// a value typed into a field takes back the "leave empty" of it
	const change = (next: string) =>
		update((s) => ({
			...s,
			values: { ...s.values, [field.key]: next },
			confirmedEmpty:
				next === ""
					? s.confirmedEmpty
					: s.confirmedEmpty.filter((k) => k !== field.key),
		}));
	// the template's own default is empty: the owner types a value or says that it stays empty
	const asksEmpty = field.emptyNeedsConfirm === true && !field.required;
	const left = state.confirmedEmpty.includes(field.key);
	return (
		<Field label={field.label} htmlFor={id}>
			{options ? (
				<select
					id={id}
					value={value}
					required={field.required}
					onChange={(event) => change(event.target.value)}
				>
					<option value="">Choose…</option>
					{options.map((o) => (
						<option key={o.value} value={o.value}>
							{o.label}
						</option>
					))}
				</select>
			) : (
				<Input
					min={field.min}
					max={field.max}
					id={id}
					type={
						field.type === "secret"
							? "password"
							: field.format === "number"
								? "number"
								: field.format === "email"
									? "email"
									: "text"
					}
					value={value}
					required={field.required}
					onChange={(event) => change(event.target.value)}
				/>
			)}
			{asksEmpty ? (
				<Checkbox
					label="Leave empty"
					aria-label={`Leave ${field.label} empty`}
					checked={left && value === ""}
					disabled={value !== ""}
					onChange={(event) =>
						update((s) => ({
							...s,
							confirmedEmpty: event.target.checked
								? [
										...s.confirmedEmpty.filter((k) => k !== field.key),
										field.key,
									]
								: s.confirmedEmpty.filter((k) => k !== field.key),
						}))
					}
				/>
			) : null}
		</Field>
	);
}

export function StepSettings({ ctx, state, update }: StepProps) {
	const asked = ctx.app.fields.filter((f) => f.type !== "generated");
	// a setting that has to be typed or left empty on purpose is not tucked away: Continue waits for it
	const shown = (f: CatalogField) => f.required || f.emptyNeedsConfirm;
	const required = asked.filter(shown);
	const optional = asked.filter((f) => !shown(f));
	// the settings that wait for a value or a tick: with two or more, one button leaves them all empty
	const waiting = required.filter(
		(f) =>
			f.emptyNeedsConfirm &&
			!f.required &&
			(state.values[f.key] ?? "") === "" &&
			!state.confirmedEmpty.includes(f.key),
	);
	const leaveRest = () =>
		update((s) => ({
			...s,
			confirmedEmpty: [
				...s.confirmedEmpty,
				...waiting
					.map((f) => f.key)
					.filter((k) => !s.confirmedEmpty.includes(k)),
			],
		}));
	const made = ctx.app.fields.filter((f) => f.type === "generated");
	return (
		<>
			<div className="sto-group">
				<div className="sto-cell">
					<Field
						label="Name"
						htmlFor="sto-name"
						error={nameError(state.name, ctx.taken) ?? undefined}
					>
						<Input
							id="sto-name"
							value={state.name}
							onChange={(event) =>
								update((s) => ({
									...s,
									name: event.target.value.toLowerCase(),
								}))
							}
						/>
					</Field>
				</div>
				{required.map((field) => (
					<div className="sto-cell" key={field.key}>
						<ValueField field={field} state={state} update={update} />
					</div>
				))}
			</div>
			{waiting.length > 1 ? (
				<div className="sto-actions">
					<Button variant="ghost" onClick={leaveRest}>
						Leave the rest empty
					</Button>
				</div>
			) : null}
			{optional.length > 0 ? (
				<details className="sto-group">
					<summary className="sto-cell">More settings</summary>
					{optional.map((field) => (
						<div className="sto-cell" key={field.key}>
							<ValueField field={field} state={state} update={update} />
						</div>
					))}
				</details>
			) : null}
			{made.length > 0 ? (
				<div className="sto-group">
					{made.map((field) => (
						<div className="sto-cell sto-cell-h" key={field.key}>
							<h3>{field.label}</h3>
							<span className="muted">made for you</span>
						</div>
					))}
				</div>
			) : null}
		</>
	);
}
