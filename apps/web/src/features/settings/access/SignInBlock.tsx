import {
	browserNetworkName,
	LAN_KEEPS_PASSWORD,
	NETWORK_LABELS,
	NETWORKS,
	type Network,
	type NewDevices,
	PASSKEY_ONLY_INACTIVE,
	PASSKEY_ONLY_NEEDS_PASSKEY,
	PASSKEY_ONLY_SUGGESTED,
	PASSWORDLESS_OVERRIDES,
	SIGNIN_DEFAULTS,
	type SignInRule,
	type SignInRules,
} from "@neo/shared";
import type { ReactNode } from "react";
import { Checkbox, Input, Select, Switch } from "@/components/ui/fields";
import { HOST_NOUN } from "@/lib/words";

/** The ranges the server accepts (`validateSignIn`): `idleMinutes` 5-1440 or none, `maxHours` 1-720. */
export const IDLE_RANGE = { min: 5, max: 1440 } as const;
export const MAX_RANGE = { min: 1, max: 720 } as const;

const inRange = (value: number, range: { min: number; max: number }) =>
	Number.isInteger(value) && value >= range.min && value <= range.max;

/** What is wrong with the numbers of one network's rule, in words; empty when it is fine. */
export function ruleProblems(rule: SignInRule): {
	idle?: string;
	max?: string;
} {
	return {
		idle:
			rule.idleMinutes !== null && !inRange(rule.idleMinutes, IDLE_RANGE)
				? `${IDLE_RANGE.min} to ${IDLE_RANGE.max} minutes.`
				: undefined,
		max: !inRange(rule.maxHours, MAX_RANGE)
			? `${MAX_RANGE.min} to ${MAX_RANGE.max} hours.`
			: undefined,
	};
}

/** Whether every network's numbers are in range (Save waits for it). */
export const signInValid = (rules: SignInRules) =>
	NETWORKS.every((net) => {
		const problems = ruleProblems(rules[net]);
		return !problems.idle && !problems.max;
	});

const NEW_DEVICES: { value: NewDevices; label: string; hint: string }[] = [
	{
		value: "device-button",
		label: "Devices, button or command",
		hint: "Also from your devices.",
	},
	{ value: "button", label: "Button or command", hint: "At the server only." },
	{
		value: "device-cli",
		label: "Devices or command",
		hint: "Your devices, or the command.",
	},
	{
		value: "cli",
		label: "Command only",
		hint: "Only the command on the server.",
	},
	{
		value: "none",
		label: "Not allowed",
		hint: "Only approved browsers get in.",
	},
];
const hintOf = (value: NewDevices) =>
	NEW_DEVICES.find((option) => option.value === value)?.hint;

/** What the block needs of the passkeys: whether one works for the RP ID, which RP ID, and whether the account switched passwordless on. */
export interface PasskeyFacts {
	working: boolean;
	rpId: string | null;
	passwordless: boolean;
}
const NO_PASSKEYS: PasskeyFacts = {
	working: false,
	rpId: null,
	passwordless: false,
};

const SIGN_WITH = [
	{ value: "either", label: "Passkey or password + code" },
	{ value: "passkey", label: "Passkey only" },
] as const;

const asNumber = (text: string) =>
	text.trim() === "" ? Number.NaN : Number(text);
const shown = (value: number) => (Number.isNaN(value) ? "" : String(value));

/**
 * The "Sign-in" block of Network access: one column per network with the four rules the server enforces (sign-in on or off, how a new
 * device is approved, when an idle session ends, how long a session may last). The LAN's switch is locked on and "Not allowed" is not
 * offered there: the LAN is where a device is first approved. The server validates everything again on save.
 */
export function SignInBlock({
	rules,
	disabled,
	onChange,
	passkeys = NO_PASSKEYS,
}: {
	rules: SignInRules;
	disabled: boolean;
	onChange: (next: SignInRules) => void;
	passkeys?: PasskeyFacts;
}) {
	const set = (net: Network, patch: Partial<SignInRule>) =>
		onChange({ ...rules, [net]: { ...rules[net], ...patch } });

	const row = (
		title: string,
		desc: string,
		cell: (net: Network) => ReactNode,
		// `wide`: a line per network, for choices too long for a column; `nameOf` names the network on that line
		{ wide = false, nameOf = (net: Network) => NETWORK_LABELS[net] } = {},
	) => (
		<div className={wide ? "acc-row is-wide" : "acc-row"}>
			<div className="acc-app">
				<b>{title}</b>
				<span>{desc}</span>
			</div>
			{NETWORKS.map((net) => (
				<div key={net} className="acc-cell">
					<span className="acc-net" aria-hidden="true">
						{nameOf(net)}
					</span>
					{cell(net)}
				</div>
			))}
		</div>
	);

	return (
		<div>
			{passkeys.working && passkeys.passwordless ? (
				<p className="muted t13" role="note">
					{PASSWORDLESS_OVERRIDES}
				</p>
			) : null}
			<div className="acc-head" aria-hidden="true">
				<span>Rule</span>
				{NETWORKS.map((net) => (
					<span key={net}>{NETWORK_LABELS[net]}</span>
				))}
			</div>
			{row(
				"May sign in",
				"Whether a browser on this network may sign in at all.",
				(net) =>
					net === "lan" ? (
						<span className="acc-locked">
							On<small>The LAN cannot be switched off</small>
						</span>
					) : (
						<Switch
							aria-label={`Sign-in on ${NETWORK_LABELS[net]}`}
							checked={rules[net].allowed}
							disabled={disabled}
							onChange={(event) => set(net, { allowed: event.target.checked })}
						/>
					),
			)}
			{row(
				"New browsers",
				`Who can approve a browser the ${HOST_NOUN} does not know yet. Devices are the ones you have approved.`,
				(net) => (
					<div className="acc-num">
						<Select
							aria-label={`New browsers on ${browserNetworkName(net)}`}
							value={rules[net].newDevices}
							disabled={disabled}
							options={NEW_DEVICES.map(({ value, label }) => ({
								value,
								label,
								disabled: net === "lan" && value === "none",
							}))}
							onChange={(event) =>
								set(net, { newDevices: event.target.value as NewDevices })
							}
						/>
						<small>{hintOf(rules[net].newDevices)}</small>
					</div>
				),
				{ wide: true, nameOf: browserNetworkName },
			)}
			{row(
				"Sign in with",
				"What proves who signs in from this network.",
				(net) => {
					if (net === "lan")
						return (
							<span className="acc-locked">
								Passkey or password + code<small>{LAN_KEEPS_PASSWORD}</small>
							</span>
						);
					const rule = rules[net];
					const inactive = rule.passkeyOnly && !passkeys.working;
					return (
						<div className="acc-num">
							<Select
								aria-label={`Sign in with on ${NETWORK_LABELS[net]}`}
								value={rule.passkeyOnly ? "passkey" : "either"}
								disabled={disabled}
								options={SIGN_WITH.map((option) => ({
									...option,
									// The server refuses it without a passkey that works (D6); a stored one can still be switched off.
									disabled: option.value === "passkey" && !passkeys.working,
								}))}
								onChange={(event) =>
									set(net, { passkeyOnly: event.target.value === "passkey" })
								}
							/>
							{!passkeys.working && !rule.passkeyOnly ? (
								<small>{PASSKEY_ONLY_NEEDS_PASSKEY}</small>
							) : null}
							{inactive ? (
								<span className="acc-problem">
									{PASSKEY_ONLY_INACTIVE(passkeys.rpId ?? "this panel")}
								</span>
							) : null}
							{net === "internet" && !rule.passkeyOnly ? (
								<small>{PASSKEY_ONLY_SUGGESTED}</small>
							) : null}
						</div>
					);
				},
			)}
			{row(
				"Ends after last tab",
				"Minutes after the last open tab until the session ends.",
				(net) => {
					const rule = rules[net];
					const problem = ruleProblems(rule).idle;
					return (
						<div className="acc-num">
							{rule.idleMinutes === null ? (
								<span className="acc-locked">Stays open</span>
							) : (
								<Input
									type="number"
									inputMode="numeric"
									aria-label={`Minutes until an idle session ends on ${NETWORK_LABELS[net]}`}
									min={IDLE_RANGE.min}
									max={IDLE_RANGE.max}
									invalid={Boolean(problem)}
									value={shown(rule.idleMinutes)}
									disabled={disabled}
									onChange={(event) =>
										set(net, { idleMinutes: asNumber(event.target.value) })
									}
								/>
							)}
							<Checkbox
								label="Stays open"
								aria-label={`Idle sessions stay open on ${NETWORK_LABELS[net]}`}
								checked={rule.idleMinutes === null}
								disabled={disabled}
								onChange={(event) =>
									set(net, {
										idleMinutes: event.target.checked
											? null
											: (SIGNIN_DEFAULTS[net].idleMinutes ?? 10),
									})
								}
							/>
							{problem ? (
								<span role="alert" className="acc-problem">
									{problem}
								</span>
							) : null}
						</div>
					);
				},
			)}
			{row(
				"At most",
				"Hours until the session ends whatever happens.",
				(net) => {
					const rule = rules[net];
					const problem = ruleProblems(rule).max;
					return (
						<div className="acc-num">
							<Input
								type="number"
								inputMode="numeric"
								aria-label={`Hours a session may last on ${NETWORK_LABELS[net]}`}
								min={MAX_RANGE.min}
								max={MAX_RANGE.max}
								invalid={Boolean(problem)}
								value={shown(rule.maxHours)}
								disabled={disabled}
								onChange={(event) =>
									set(net, { maxHours: asNumber(event.target.value) })
								}
							/>
							{problem ? (
								<span role="alert" className="acc-problem">
									{problem}
								</span>
							) : null}
						</div>
					);
				},
			)}
		</div>
	);
}
