import { Button } from "@/components/ui/button";
import { Status } from "@/components/ui/status-dot";

export type TokenCheck =
	| { state: "idle" }
	| { state: "checking" }
	| { state: "ok"; zone: string }
	| { state: "error"; message: string };

/**
 * The Cloudflare token input. It is a password input with no prefilled value, the text lives in the parent's state only
 * until it is sent, and it is never rendered back: a saved token shows as four dots and its last four characters.
 */
export function TokenField({
	id,
	value,
	onChange,
	check,
	onCheck,
	saved,
	onReplace,
	disabled,
}: {
	id: string;
	value: string;
	onChange: (value: string) => void;
	check: TokenCheck;
	onCheck: () => void;
	/** The token that is already saved: the last four characters and the zone it was verified for. */
	saved?: { last4: string | null; zone: string | null };
	/** Called to type a new token instead of the saved one. */
	onReplace?: () => void;
	disabled?: boolean;
}) {
	if (saved && !value && onReplace) {
		return (
			<div className="set-gw-tok">
				<div className="set-gw-tokv">
					<span className="mono">•••• {saved.last4 ?? "????"}</span>
					<Status kind="running">
						Valid, Zone:DNS:Edit on {saved.zone ?? "the zone"}
					</Status>
				</div>
				<Button size="sm" onClick={onReplace} disabled={disabled}>
					Replace token
				</Button>
			</div>
		);
	}
	return (
		<>
			<div className="set-gw-tok">
				<input
					id={id}
					className="control mono"
					type="password"
					autoComplete="off"
					spellCheck={false}
					placeholder="Paste a token"
					value={value}
					disabled={disabled}
					onChange={(event) => onChange(event.target.value)}
				/>
				<Button
					size="sm"
					icon="key"
					loading={check.state === "checking"}
					disabled={
						disabled || value.trim() === "" || check.state === "checking"
					}
					onClick={onCheck}
				>
					Test token
				</Button>
			</div>
			<div className="set-gw-tokst" aria-live="polite">
				{check.state === "ok" ? (
					<Status kind="running">Token works for {check.zone}</Status>
				) : null}
				{check.state === "error" ? (
					<Status kind="error">{check.message}</Status>
				) : null}
			</div>
		</>
	);
}
