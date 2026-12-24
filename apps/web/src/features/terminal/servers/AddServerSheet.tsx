import {
	type BoxColor,
	PASSWORD_MESSAGE,
	type SshServerAddInput,
	SshServerAddress,
	SshServerName,
	SshServerPassword,
	SshServerPort,
	type SshServerProbeResult,
	type SshServerTestResult,
	SshServerUser,
	type SshServerView,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { ColourField } from "@/components/ColourField";
import { DONE, type GoState } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import { useKeepMounted } from "@/lib/window";
import { HostKeyCard } from "./HostKeyCard";
import { useRefreshServers } from "./queries";
import {
	type KeyHow,
	offers,
	ServerSignInStep,
	type SignInChoice,
} from "./ServerSignInStep";
import { TestResult } from "./TestResult";

const STEPS = ["Address", "Host key", "Sign-in", "Test"] as const;

const EMPTY = {
	name: "",
	address: "",
	port: "22",
	user: "",
	jumpId: "",
	colour: "blue" as BoxColor,
	group: "",
};
type Fields = typeof EMPTY;
type Problems = Partial<Record<keyof Fields, string>>;

/** The checks the server makes again, so a mistake is said at its field. */
function problemsOf(
	fields: Fields,
	servers: readonly SshServerView[],
): Problems {
	const found: Problems = {};
	const check = (
		key: keyof Fields,
		result: { success: boolean; error?: { issues: { message: string }[] } },
	) => {
		if (!result.success) found[key] = result.error?.issues[0]?.message;
	};
	check("name", SshServerName.safeParse(fields.name));
	check("address", SshServerAddress.safeParse(fields.address.trim()));
	check("port", SshServerPort.safeParse(Number(fields.port)));
	check("user", SshServerUser.safeParse(fields.user.trim()));
	const name = fields.name.trim();
	if (servers.some((s) => s.name === name))
		found.name = `A server named ${name} is already saved.`;
	return found;
}

/** The button that caused a failure sits below the steps: the reason is brought into view when it appears. */
const reveal = (node: HTMLElement | null) =>
	node?.scrollIntoView?.({ block: "nearest" });

/**
 * Add a server: Address, Host key, Sign-in, Test (design section 4). A password lives in this component's state until the
 * call that carries it is made, and nowhere else: the calls go through `trpcClient`, not through a query or mutation.
 */
export function AddServerSheet({
	servers,
	onClose,
	onOpenSession,
}: {
	servers: readonly SshServerView[];
	/** With `DONE` once what was typed is saved. */
	onClose: (state?: GoState) => void;
	onOpenSession: (server: SshServerView) => void;
}) {
	const retry = useRetryAfterConfirm();
	const refresh = useRefreshServers();
	const [step, setStep] = useState(0);
	const [fields, setFields] = useState(EMPTY);
	const [problems, setProblems] = useState<Problems>({});
	const [probe, setProbe] = useState<SshServerProbeResult>();
	const [choice, setChoice] = useState<SignInChoice>("own");
	const [vaultKey, setVaultKey] = useState("");
	const [how, setHow] = useState<KeyHow>("install");
	const [password, setPassword] = useState("");
	const [passwordError, setPasswordError] = useState<string>();
	const [saved, setSaved] = useState<SshServerView>();
	const [test, setTest] = useState<SshServerTestResult>();
	const [failure, setFailure] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [backups, setBackups] =
		useState<{ name: string; address: string; port: number; user: string }[]>();
	// what was typed is in this sheet only, until the server is saved
	useKeepMounted(
		password !== "" ||
			(!saved && JSON.stringify(fields) !== JSON.stringify(EMPTY)),
	);
	const vaultKeys = useQuery({
		queryKey: ["vault", "keys"],
		queryFn: () => trpcClient.sshKeys.list.query(),
		enabled: step === 2,
	}).data?.map((key) => key.name);

	const set = (patch: Partial<Fields>) => {
		setFields((current) => ({ ...current, ...patch }));
		setProblems({});
	};
	const name = fields.name.trim();
	const address = fields.address.trim();
	const user = fields.user.trim();
	const port = Number(fields.port);
	const at = {
		address,
		port,
		user,
		...(fields.jumpId ? { jumpId: fields.jumpId } : {}),
	};

	/** One step's calls: the button is busy, a failure is shown, a cancelled confirmation changes nothing. */
	const run = async (work: () => Promise<void>) => {
		setBusy(true);
		setFailure(undefined);
		try {
			await work();
		} catch (error) {
			if (!isConfirmCancelled(error)) setFailure(errorText(error));
		} finally {
			setBusy(false);
		}
	};

	const check = () =>
		run(async () => {
			const result = await trpcClient.sshServers.probe.mutate(at);
			setProbe(result);
			setChoice(offers(result.authMethods).keys ? "own" : "password");
			setStep(1);
		});

	const add = async (
		signIn: SshServerAddInput["signIn"],
	): Promise<SshServerView> => {
		const group = fields.group.trim();
		const view = await retry(
			() =>
				trpcClient.sshServers.add.mutate({
					...at,
					name,
					trustedFingerprint: probe?.hostKey?.fingerprint ?? "",
					signIn,
					colour: fields.colour,
					...(group ? { group } : {}),
				}),
			{ summary: [`Save the server ${name} (${user}@${address})`] },
		);
		setSaved(view);
		void refresh();
		return view;
	};

	const addWithKey = () =>
		add({
			kind: "key",
			key:
				choice === "vault"
					? { source: "vault", id: vaultKey || (vaultKeys?.[0] ?? "") }
					: { source: "own" },
		});

	const runTest = async (id: string) => {
		setTest(await trpcClient.sshServers.test.mutate({ id }));
		setStep(3);
		void refresh();
	};

	/** The typed password, taken out of the field as the call that uses it starts. */
	const takePassword = () => {
		if (password === "") {
			setPasswordError("Enter the password.");
			return null;
		}
		if (!SshServerPassword.safeParse(password).success) {
			setPasswordError(PASSWORD_MESSAGE);
			return null;
		}
		setPassword("");
		setPasswordError(undefined);
		return password;
	};

	// With a saved password the Test is the save: neod keeps a password only after it signed in.
	const testPassword = () => {
		if (saved) return run(() => runTest(saved.id));
		const secret = takePassword();
		if (secret === null) return;
		return run(async () => {
			const view = await add({ kind: "password", password: secret });
			await runTest(view.id);
		});
	};

	const setUp = () => {
		const secret = takePassword();
		if (secret === null) return;
		return run(async () => {
			const view = saved ?? (await addWithKey());
			await retry(
				() =>
					trpcClient.sshServers.installKey.mutate({
						id: view.id,
						password: secret,
					}),
				{ summary: [`Put neod's key on ${view.name}`] },
			);
			await runTest(view.id);
		});
	};

	const main = (): { label: string; act: () => unknown } | null => {
		if (step === 0) return { label: "Check", act: check };
		if (step === 1)
			return probe?.hostKey
				? { label: "Trust and continue", act: () => setStep(2) }
				: { label: "Try again", act: check };
		if (step === 2) {
			if (choice === "password") return { label: "Test", act: testPassword };
			if (how === "install") return { label: "Set it up", act: setUp };
			return saved
				? { label: "Test", act: () => run(() => runTest(saved.id)) }
				: {
						label: "Show the line",
						act: () => run(async () => void (await addWithKey())),
					};
		}
		return test?.ok && saved
			? { label: "Open a session", act: () => onOpenSession(saved) }
			: null;
	};
	const primary = main();

	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (busy) return;
		if (step === 0) {
			const found = problemsOf(fields, servers);
			setProblems(found);
			if (Object.keys(found).length > 0) return;
		}
		void primary?.act();
	};

	const back = () => {
		setStep(step - 1);
		setFailure(undefined);
		setPassword("");
		setPasswordError(undefined);
	};

	const prefill = () =>
		run(async () => {
			const list = await trpcClient.backups.servers.list.query();
			setBackups(list.servers);
		});

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			title="Add a server"
			subtitle="Saved servers get sessions and tabs. neod does not manage them."
			icon="server"
			size="md"
			drawer
			phone="full"
			footer={
				<>
					<Button variant="ghost" onClick={() => onClose()}>
						{saved ? (step === 3 ? "Done" : "Close") : "Cancel"}
					</Button>
					{/* a saved server keeps its address and host key: those are changed in its details */}
					{step === 1 || (step === 2 && !saved) ? (
						<Button onClick={back} disabled={busy}>
							Back
						</Button>
					) : null}
					{step === 2 && choice !== "password" && !saved ? (
						<Button
							disabled={busy}
							onClick={() =>
								void run(async () => {
									await addWithKey();
									onClose(DONE);
								})
							}
						>
							Save
						</Button>
					) : null}
					{step === 3 && !test?.ok && saved ? (
						<>
							<Button disabled={busy} onClick={() => setStep(2)}>
								Back to sign-in
							</Button>
							<Button
								disabled={busy}
								loading={busy}
								onClick={() => void run(() => runTest(saved.id))}
							>
								Test again
							</Button>
						</>
					) : null}
					{primary ? (
						<Button
							variant="primary"
							type="submit"
							form="srv-add"
							loading={busy}
							disabled={busy}
						>
							{primary.label}
						</Button>
					) : null}
				</>
			}
		>
			<ol className="srv-steps" aria-label="Steps">
				{STEPS.map((title, i) => (
					<li
						key={title}
						className={i === step ? "is-on" : i < step ? "is-done" : undefined}
						aria-current={i === step ? "step" : undefined}
					>
						{title}
					</li>
				))}
			</ol>
			<form id="srv-add" onSubmit={submit} noValidate>
				{failure ? (
					<div ref={reveal}>
						<Banner kind="error" title="Not done">
							{failure}
						</Banner>
					</div>
				) : null}
				{step === 0 ? (
					// what is being checked cannot be changed under the check
					<fieldset className="srv-fields" disabled={busy}>
						<Field label="Name" htmlFor="srv-name" error={problems.name}>
							<Input
								id="srv-name"
								value={fields.name}
								invalid={!!problems.name}
								onChange={(e) => set({ name: e.target.value })}
							/>
						</Field>
						<div className="srv-row2">
							<Field
								label="Address"
								htmlFor="srv-address"
								help="Host name or IP"
								error={problems.address}
							>
								<Input
									id="srv-address"
									mono
									value={fields.address}
									invalid={!!problems.address}
									onChange={(e) => set({ address: e.target.value })}
								/>
							</Field>
							<Field label="Port" htmlFor="srv-port" error={problems.port}>
								<Input
									id="srv-port"
									mono
									inputMode="numeric"
									value={fields.port}
									invalid={!!problems.port}
									onChange={(e) => set({ port: e.target.value })}
								/>
							</Field>
						</div>
						<div className="srv-row2">
							<Field label="User" htmlFor="srv-user" error={problems.user}>
								<Input
									id="srv-user"
									mono
									value={fields.user}
									invalid={!!problems.user}
									onChange={(e) => set({ user: e.target.value })}
								/>
							</Field>
							<Field label="Jump host" htmlFor="srv-jump">
								<Select
									id="srv-jump"
									value={fields.jumpId}
									onChange={(e) => set({ jumpId: e.target.value })}
									options={[
										{ value: "", label: "None" },
										// a jump host has no jump host of its own
										...servers
											.filter((s) => s.jumpId === null)
											.map((s) => ({ value: s.id, label: s.name })),
									]}
								/>
							</Field>
						</div>
						<ColourField
							value={fields.colour}
							sample={fields.name.trim() || "Preview"}
							onChange={(colour) => set({ colour })}
						/>
						<Field label="Group" htmlFor="srv-group" optional>
							<Input
								id="srv-group"
								maxLength={40}
								value={fields.group}
								onChange={(e) => set({ group: e.target.value })}
							/>
						</Field>
						{backups === undefined ? (
							<button type="button" className="srv-link" onClick={prefill}>
								Use the address of a backed-up server
							</button>
						) : backups.length === 0 ? (
							<p className="dim">Backups has no server yet.</p>
						) : (
							<Field label="Backed-up server" htmlFor="srv-backup">
								<Select
									id="srv-backup"
									value=""
									options={[
										{ value: "", label: "Choose one…" },
										...backups.map((b) => ({
											value: b.name,
											label: `${b.name} (${b.address})`,
										})),
									]}
									onChange={(e) => {
										const b = backups.find((x) => x.name === e.target.value);
										if (b)
											set({
												name: fields.name || b.name,
												address: b.address,
												port: String(b.port),
												user: b.user,
											});
									}}
								/>
							</Field>
						)}
					</fieldset>
				) : null}
				{step === 1 ? (
					probe?.hostKey ? (
						<HostKeyCard name={name} {...probe.hostKey} />
					) : (
						<Banner kind="error" title={`${name} was not reached`}>
							{probe?.error ?? "The server showed no host key."}
						</Banner>
					)
				) : null}
				{step === 2 ? (
					<ServerSignInStep
						name={name}
						user={user}
						authMethods={probe?.authMethods ?? []}
						saved={saved !== undefined}
						choice={choice}
						onChoice={(next) => {
							setChoice(next);
							setPassword("");
							setPasswordError(undefined);
							setFailure(undefined);
						}}
						vaultKeys={vaultKeys}
						vaultKey={vaultKey}
						onVaultKey={setVaultKey}
						how={how}
						onHow={(next) => {
							setHow(next);
							setPassword("");
							setPasswordError(undefined);
						}}
						password={password}
						onPassword={(value) => {
							setPassword(value);
							setPasswordError(undefined);
						}}
						passwordError={passwordError}
						publicLine={
							saved?.signIn.kind === "key" ? saved.signIn.publicLine : null
						}
					/>
				) : null}
				{step === 3 && test ? <TestResult name={name} result={test} /> : null}
			</form>
		</Dialog>
	);
}
