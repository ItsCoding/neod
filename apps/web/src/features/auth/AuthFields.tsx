import clsx from "clsx";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/icons";
import { Input } from "@/components/ui/fields";
import { copyText } from "@/lib/hooks";

/**
 * The inputs of the auth screens (visual pieces; the screens own the state and the calls).
 */

/**
 * A field for a password manager: it learns which account the password belongs to. There is one owner and no user name to type, so
 * the field is out of sight and out of the tab order.
 */
export function UsernameHint() {
	return (
		<input
			type="text"
			name="username"
			autoComplete="username"
			defaultValue="admin"
			readOnly
			tabIndex={-1}
			aria-hidden="true"
			className="sr-only"
		/>
	);
}

/** A password input with a reveal toggle. Only the `id` and `label` of the visible field are exposed to assistive technology. */
export function PasswordField({
	id,
	label,
	value,
	onChange,
	autoComplete = "current-password",
	autoFocus,
	placeholder,
	hint,
	invalid,
}: {
	id: string;
	label: string;
	value: string;
	onChange: (value: string) => void;
	autoComplete?: "current-password" | "new-password";
	autoFocus?: boolean;
	placeholder?: string;
	hint?: ReactNode;
	invalid?: boolean;
}) {
	const [shown, setShown] = useState(false);
	return (
		<div>
			<label htmlFor={id} className="auth-label">
				{label}
			</label>
			<div className="auth-field">
				<Input
					id={id}
					type={shown ? "text" : "password"}
					autoComplete={autoComplete}
					autoFocus={autoFocus}
					required
					placeholder={placeholder}
					invalid={invalid}
					value={value}
					onChange={(event) => onChange(event.target.value)}
				/>
				<button
					type="button"
					className="auth-reveal"
					aria-label={shown ? "Hide password" : "Show password"}
					aria-pressed={shown}
					onClick={() => setShown(!shown)}
				>
					<Icon name={shown ? "eye-off" : "eye"} size="sm" />
				</button>
			</div>
			{hint ? <div className="auth-hint">{hint}</div> : null}
		</div>
	);
}

const SIX_DIGITS = /^\d{0,6}$/;

/**
 * The code of an authenticator app, drawn as six boxes. It is one real field: a code typed or pasted with letters, dashes or more than
 * six characters (a recovery code) leaves the boxes and shows its own text.
 */
export function CodeField({
	id,
	value,
	onChange,
	autoFocus,
}: {
	id: string;
	value: string;
	onChange: (value: string) => void;
	autoFocus?: boolean;
}) {
	const boxes = SIX_DIGITS.test(value);
	const next = Math.min(value.length, 5);
	return (
		<div className="auth-code">
			{boxes ? (
				<div className="auth-cells" aria-hidden="true">
					{[0, 1, 2, 3, 4, 5].map((index) => (
						<div
							key={index}
							className={clsx("auth-cell", index === next && "is-on")}
						>
							{value[index] ?? ""}
						</div>
					))}
				</div>
			) : null}
			{/* No inputMode: a numeric keyboard would hide the letters and dashes of a recovery code. */}
			<Input
				id={id}
				className={boxes ? "is-cells" : "is-plain"}
				autoComplete="one-time-code"
				autoFocus={autoFocus}
				required
				value={value}
				onChange={(event) => onChange(event.target.value)}
			/>
		</div>
	);
}

/** The Passkey | Password + code switch. */
export function MethodSwitch<T extends string>({
	value,
	onChange,
	options,
}: {
	value: T;
	onChange: (value: T) => void;
	options: readonly { value: T; label: string; icon: "key" | "lock" }[];
}) {
	return (
		<fieldset className="auth-seg">
			<legend className="sr-only">Sign in with</legend>
			{options.map((option) => (
				<button
					key={option.value}
					type="button"
					aria-pressed={value === option.value}
					onClick={() => onChange(option.value)}
				>
					<Icon name={option.icon} size="sm" />
					{option.label}
				</button>
			))}
		</fieldset>
	);
}

/** A shell command to run on the host, with a Copy button. */
export function CommandLine({ command }: { command: string }) {
	const [copied, setCopied] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	return (
		<div className="auth-cmd">
			<span>
				<i>$ </i>
				{command}
			</span>
			<button
				type="button"
				className="btn btn-sm"
				onClick={() => {
					void copyText(command);
					setCopied(true);
					clearTimeout(timer.current);
					timer.current = setTimeout(() => setCopied(false), 1500);
				}}
			>
				{copied ? "Copied" : "Copy"}
			</button>
		</div>
	);
}
