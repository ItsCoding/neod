import clsx from "clsx";
import {
	type ComponentProps,
	type CSSProperties,
	type ReactNode,
	useEffect,
	useId,
	useState,
} from "react";
import { Icon, type IconName } from "@/components/icons";
import { copyText, useControllable } from "@/lib/hooks";
import { Tile } from "./table";

/** Label, control, error and help text. Give the control the same `id` as `htmlFor`. */
export function Field({
	label,
	htmlFor,
	help,
	error,
	optional,
	className,
	children,
}: {
	label?: string;
	htmlFor?: string;
	help?: ReactNode;
	error?: string;
	optional?: boolean;
	className?: string;
	children: ReactNode;
}) {
	const errorId = useId();
	// The control may sit inside wrappers of the caller, so it is found by the id the label names. After every render: a
	// control that was drawn again is described again. Only the error's own id is added and taken back.
	useEffect(() => {
		const control =
			error && htmlFor ? document.getElementById(htmlFor) : undefined;
		if (!control) return;
		const others = () =>
			(control.getAttribute("aria-describedby") ?? "")
				.split(" ")
				.filter((id) => id !== "" && id !== errorId);
		control.setAttribute("aria-describedby", [...others(), errorId].join(" "));
		return () => {
			const rest = others().join(" ");
			if (rest) control.setAttribute("aria-describedby", rest);
			else control.removeAttribute("aria-describedby");
		};
	});
	return (
		<div className={clsx("field", className)}>
			{label ? (
				<label className="label" htmlFor={htmlFor}>
					{label}
					{optional ? <span className="opt">Optional</span> : null}
				</label>
			) : null}
			{children}
			{error ? (
				<div className="err" id={errorId} role="alert">
					<Icon name="alert-circle" size="sm" />
					{error}
				</div>
			) : null}
			{help ? <div className="help">{help}</div> : null}
		</div>
	);
}

type InputProps = Omit<ComponentProps<"input">, "prefix"> & {
	mono?: boolean;
	invalid?: boolean;
	icon?: IconName;
	prefix?: ReactNode;
	suffix?: ReactNode;
};

export function Input({
	mono,
	invalid,
	icon,
	prefix,
	suffix,
	className,
	...props
}: InputProps) {
	const input = (
		<input
			className={clsx(
				"control",
				mono && "mono",
				invalid && "is-invalid",
				className,
			)}
			aria-invalid={invalid || undefined}
			autoComplete="off"
			spellCheck={false}
			{...props}
		/>
	);
	if (!prefix && !suffix && !icon) return input;
	return (
		<div
			className={clsx(
				"input-group",
				invalid && "is-invalid",
				props.disabled && "is-disabled",
			)}
		>
			{icon ? (
				<span className="pre bare">
					<Icon name={icon} size="sm" />
				</span>
			) : null}
			{prefix ? <span className="pre">{prefix}</span> : null}
			{input}
			{suffix ? <span className="suf">{suffix}</span> : null}
		</div>
	);
}

export function Textarea({
	mono,
	className,
	...props
}: ComponentProps<"textarea"> & { mono?: boolean }) {
	return (
		<textarea
			className={clsx("control", mono && "mono", className)}
			rows={4}
			spellCheck={false}
			{...props}
		/>
	);
}

export function Select({
	options,
	...props
}: ComponentProps<"select"> & {
	options: (string | { value: string; label: string; disabled?: boolean })[];
}) {
	return (
		<div className="select">
			<select className="control" {...props}>
				{options.map((o) => {
					const opt = typeof o === "string" ? { value: o, label: o } : o;
					return (
						<option
							key={opt.value}
							value={opt.value}
							disabled={"disabled" in opt && opt.disabled}
						>
							{opt.label}
						</option>
					);
				})}
			</select>
		</div>
	);
}

/** Switch. With `desc` it renders a settings row (label and description left, switch right). */
export function Switch({
	label,
	desc,
	className,
	...props
}: Omit<ComponentProps<"input">, "type" | "role"> & {
	label?: string;
	desc?: ReactNode;
}) {
	const sw = (
		<label className={clsx("switch", className)}>
			{/* biome-ignore lint/a11y/useAriaPropsForRole: a native checkbox carries the checked state */}
			<input type="checkbox" role="switch" {...props} />
			<span className="switch-ui" />
			{label && !desc ? <span>{label}</span> : null}
			{label && desc ? <span className="sr-only">{label}</span> : null}
		</label>
	);
	if (!desc) return sw;
	return (
		<div className="switch-row">
			<div>
				<div className="t">{label}</div>
				<div className="d">{desc}</div>
			</div>
			{sw}
		</div>
	);
}

function Choice({
	kind,
	label,
	desc,
	...props
}: Omit<ComponentProps<"input">, "type"> & {
	kind: "checkbox" | "radio";
	label: string;
	desc?: ReactNode;
}) {
	return (
		<label className={kind === "checkbox" ? "cb" : "rb"}>
			<input type={kind} {...props} />
			<span>
				{label}
				{desc ? <span className="d">{desc}</span> : null}
			</span>
		</label>
	);
}

export const Checkbox = (
	props: Omit<ComponentProps<typeof Choice>, "kind">,
) => <Choice kind="checkbox" {...props} />;
export const Radio = (props: Omit<ComponentProps<typeof Choice>, "kind">) => (
	<Choice kind="radio" {...props} />
);

/** Selectable cards (radio group), e.g. stack source: inline / directory / git. */
export function RadioCards({
	name,
	label,
	options,
	value,
	defaultValue,
	onValueChange,
}: {
	name: string;
	/** The group's accessible name, where no heading stands above it. */
	label?: string;
	options: {
		value: string;
		title: string;
		desc?: string;
		icon?: IconName;
		disabled?: boolean;
	}[];
	value?: string;
	defaultValue?: string;
	onValueChange?: (value: string) => void;
}) {
	const [current, set] = useControllable(
		value,
		defaultValue ?? options[0]?.value ?? "",
		onValueChange,
	);
	return (
		<div className="rcards" role="radiogroup" aria-label={label}>
			{options.map((o) => (
				<label className="rcard" key={o.value}>
					<input
						type="radio"
						name={name}
						value={o.value}
						checked={o.value === current}
						disabled={o.disabled}
						onChange={() => set(o.value)}
					/>
					{o.icon ? <Tile icon={o.icon} /> : null}
					<div>
						<b>{o.title}</b>
						{o.desc ? <span className="d">{o.desc}</span> : null}
					</div>
					<span className="rc-check">
						<Icon name="check" />
					</span>
				</label>
			))}
		</div>
	);
}

/** Range input with a live value readout. */
export function Slider({
	label,
	min = 0,
	max = 100,
	step = 1,
	value,
	defaultValue,
	onValueChange,
	unit = "",
	decimals = 0,
	format,
	marks,
	name,
	id,
}: {
	label: string;
	min?: number;
	max?: number;
	step?: number;
	value?: number;
	defaultValue?: number;
	onValueChange?: (value: number) => void;
	unit?: string;
	decimals?: number;
	/** Shows the value in the owner's words (e.g. "8.6 GB") instead of the number and `unit`; also the spoken value. */
	format?: (value: number) => string;
	marks?: string[];
	name?: string;
	id?: string;
}) {
	const [v, set] = useControllable(value, defaultValue ?? min, onValueChange);
	const pct = ((v - min) / (max - min)) * 100;
	const shown = format?.(v);
	return (
		<>
			<div className="slider-wrap">
				<input
					type="range"
					className="slider"
					name={name}
					id={id}
					min={min}
					max={max}
					step={step}
					value={v}
					aria-label={label}
					aria-valuetext={shown}
					style={{ "--pct": `${pct}%` } as CSSProperties}
					onChange={(e) => set(Number(e.target.value))}
				/>
				<output className="slider-val">
					{shown === undefined ? (
						<>
							<span>{v.toFixed(decimals)}</span>
							<small>{unit}</small>
						</>
					) : (
						<span>{shown}</span>
					)}
				</output>
			</div>
			{marks ? (
				<div className="slider-marks">
					{marks.map((m) => (
						<span key={m}>{m}</span>
					))}
				</div>
			) : null}
		</>
	);
}

/** Numeric stepper with minus/plus buttons. */
export function Stepper({
	label,
	min = 0,
	max = 999,
	step = 1,
	value,
	defaultValue,
	onValueChange,
	unit,
	name,
}: {
	label: string;
	min?: number;
	max?: number;
	step?: number;
	value?: number;
	defaultValue?: number;
	onValueChange?: (value: number) => void;
	unit?: string;
	name?: string;
}) {
	const [v, set] = useControllable(value, defaultValue ?? min, onValueChange);
	const clamp = (n: number) => Math.min(max, Math.max(min, n));
	return (
		<div className="stepper">
			{unit ? <span className="unit">{unit}</span> : null}
			<button
				type="button"
				aria-label="Decrease"
				disabled={v <= min}
				onClick={() => set(clamp(v - step))}
			>
				<Icon name="minus" />
			</button>
			<input
				type="number"
				name={name}
				min={min}
				max={max}
				step={step}
				value={v}
				aria-label={label}
				onChange={(e) => {
					const n = Number(e.target.value);
					if (!Number.isNaN(n)) set(clamp(n));
				}}
			/>
			<button
				type="button"
				aria-label="Increase"
				disabled={v >= max}
				onClick={() => set(clamp(v + step))}
			>
				<Icon name="plus" />
			</button>
		</div>
	);
}

/** Read-only mono field with a copy button. */
export function CopyField({
	value,
	label = "Value",
}: {
	value: string;
	label?: string;
}) {
	const [done, setDone] = useState(false);
	return (
		<div className="copyfield">
			<input readOnly value={value} aria-label={label} />
			<button
				type="button"
				className={done ? "is-done" : undefined}
				aria-label={`Copy ${label}`}
				onClick={async () => {
					await copyText(value);
					setDone(true);
					setTimeout(() => setDone(false), 1200);
				}}
			>
				<Icon name={done ? "check" : "copy"} size="sm" />
			</button>
		</div>
	);
}

/** Masked input with reveal and copy buttons (for tokens and passwords). */
export function SecretField({
	label = "Secret",
	copy = true,
	...props
}: Omit<ComponentProps<"input">, "type"> & { label?: string; copy?: boolean }) {
	const [shown, setShown] = useState(false);
	const flat: CSSProperties = { borderRadius: 0 };
	return (
		<div className="input-group">
			<input
				className="control mono"
				type={shown ? "text" : "password"}
				aria-label={label}
				autoComplete="off"
				spellCheck={false}
				{...props}
			/>
			<button
				type="button"
				className="btn btn-ghost btn-sm"
				style={flat}
				aria-label={shown ? `Hide ${label}` : `Show ${label}`}
				aria-pressed={shown}
				onClick={() => setShown(!shown)}
			>
				<Icon name={shown ? "eye-off" : "eye"} size="sm" />
			</button>
			{copy ? (
				<button
					type="button"
					className="btn btn-ghost btn-sm"
					style={flat}
					aria-label={`Copy ${label}`}
					onClick={() =>
						copyText(String(props.value ?? props.defaultValue ?? ""))
					}
				>
					<Icon name="copy" size="sm" />
				</button>
			) : null}
		</div>
	);
}

/** Bordered settings block with title, body and optional footer. */
export function FieldGroup({
	title,
	desc,
	footer,
	children,
}: {
	title?: string;
	desc?: string;
	footer?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className="fgroup">
			{title ? (
				<div className="fgroup-h">
					<h3>{title}</h3>
					{desc ? <p>{desc}</p> : null}
				</div>
			) : null}
			<div className="fgroup-b">{children}</div>
			{footer ? <div className="fgroup-f">{footer}</div> : null}
		</section>
	);
}
