import {
	type MachineDetail,
	TerminalEnrollInput,
	TerminalInstallTmuxInput,
} from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { NavLink } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/fields";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { messageOf, useFeatureIds } from "@/features/machines/detail/queries";
import { trpcClient } from "@/lib/trpc";
import { useKeepMounted } from "@/lib/window";

export const terminalAccessKey = (name: string) =>
	["machines", "terminal", name] as const;

/**
 * Terminal access to a machine (`terminal.vms`, spec 4.8). neo installs its own key for a user of the machine once, with
 * that user's password; the password is sent once and not kept. Afterwards "Open terminal" starts tmux sessions in
 * the machine the same way as on the host.
 */
export function TerminalAccessCard({ m }: { m: MachineDetail }) {
	const features = useFeatureIds().data ?? [];
	return features.includes("terminal.vms") ? <AccessCard m={m} /> : null;
}

function AccessCard({ m }: { m: MachineDetail }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const status = useQuery({
		queryKey: terminalAccessKey(m.name),
		queryFn: () => trpcClient.machines.terminal.status.query({ name: m.name }),
	});
	const [user, setUser] = useState("");
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [confirmRemove, setConfirmRemove] = useState(false);
	const [sudoPassword, setSudoPassword] = useState("");
	useKeepMounted(password !== "" || sudoPassword !== "");

	const running = m.state === "running";
	const access = status.data;

	async function enroll(event: FormEvent) {
		event.preventDefault();
		const parsed = TerminalEnrollInput.safeParse({
			name: m.name,
			user: user.trim(),
			password,
		});
		if (!parsed.success) {
			setError(
				user.trim() === ""
					? "Enter the account to log in as."
					: password === ""
						? "Enter the account's password."
						: "Use the account name as the machine knows it: lowercase letters, digits, dots, dashes and underscores.",
			);
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const result = await retryAfterConfirm(() =>
				trpcClient.machines.terminal.enroll.mutate(parsed.data),
			);
			queryClient.setQueryData(terminalAccessKey(m.name), result);
			setPassword("");
		} catch (failure) {
			setError(messageOf(failure, "Terminal access could not be set up."));
		} finally {
			setBusy(false);
		}
	}

	async function installTmux(event: FormEvent) {
		event.preventDefault();
		const parsed = TerminalInstallTmuxInput.safeParse({
			name: m.name,
			password: sudoPassword,
		});
		if (!parsed.success) {
			setError("Enter the account's password (the one sudo asks for).");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const result = await retryAfterConfirm(() =>
				trpcClient.machines.terminal.installTmux.mutate(parsed.data),
			);
			queryClient.setQueryData(terminalAccessKey(m.name), result);
		} catch (failure) {
			setError(messageOf(failure, "tmux could not be installed."));
		} finally {
			// Sent once; never kept, whatever happened.
			setSudoPassword("");
			setBusy(false);
		}
	}

	async function remove() {
		setBusy(true);
		setError(null);
		try {
			const result = await retryAfterConfirm(() =>
				trpcClient.machines.terminal.remove.mutate({ name: m.name }),
			);
			queryClient.setQueryData(terminalAccessKey(m.name), result);
			setConfirmRemove(false);
		} catch (failure) {
			setError(messageOf(failure, "Terminal access could not be removed."));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Card title="Terminal access" className="mch-termcard">
			{error ? (
				<Banner kind="error" title="Not done">
					{error}
				</Banner>
			) : null}
			{access?.enrolled ? (
				<div className="stack-12">
					<p>
						neod can open terminals in {m.name} as{" "}
						<span className="mono">{access.user}</span>, with its own key.
					</p>
					{access.tmux === false ? (
						<Banner kind="warn" title="tmux is not installed">
							<form
								className="stack-12"
								onSubmit={(event) => void installTmux(event)}
								noValidate
							>
								<p>
									neod can install it in {m.name} through its package manager.
									Enter the password of{" "}
									<span className="mono">{access.user}</span> for{" "}
									<span className="mono">sudo</span>; it is typed into the
									machine once and not kept.
								</p>
								<Field label="Sudo password" htmlFor="term-sudo-password">
									<Input
										id="term-sudo-password"
										type="password"
										autoComplete="off"
										value={sudoPassword}
										disabled={!running || busy}
										onChange={(event) => setSudoPassword(event.target.value)}
									/>
								</Field>
								<div>
									<Button
										type="submit"
										size="sm"
										variant="primary"
										loading={busy}
										disabled={!running || sudoPassword === ""}
									>
										Install tmux
									</Button>
								</div>
							</form>
						</Banner>
					) : null}
					<div className="row g8">
						<Button size="sm" variant="primary" asChild disabled={!running}>
							<NavLink
								href={`/terminal/new?target=${encodeURIComponent(m.name)}`}
							>
								Open terminal
							</NavLink>
						</Button>
						{confirmRemove ? (
							<>
								<Button
									size="sm"
									variant="danger"
									loading={busy}
									onClick={() => void remove()}
								>
									Remove access
								</Button>
								<Button size="sm" onClick={() => setConfirmRemove(false)}>
									Keep it
								</Button>
							</>
						) : (
							<Button size="sm" onClick={() => setConfirmRemove(true)}>
								Remove…
							</Button>
						)}
					</div>
					{confirmRemove ? (
						<p className="dim t12">
							neod forgets the machine's host key and drops its sessions from
							the list. The line ending in{" "}
							<span className="mono">neo-terminal</span> in
							<span className="mono"> ~/.ssh/authorized_keys</span> of{" "}
							{access.user} stays in the machine until you delete it there.
						</p>
					) : null}
				</div>
			) : (
				<form
					className="stack-12"
					onSubmit={(event) => void enroll(event)}
					noValidate
				>
					<p className="dim">
						Log in to {m.name} once with an account's password. neod installs
						its own key for that account and keeps no password. You need the
						machine running with ssh (neod can install tmux afterwards).
					</p>
					<Field label="Account" htmlFor="term-user">
						<Input
							id="term-user"
							mono
							value={user}
							placeholder="ubuntu"
							disabled={!running || busy}
							onChange={(event) => setUser(event.target.value)}
						/>
					</Field>
					<Field label="Password" htmlFor="term-password">
						<Input
							id="term-password"
							type="password"
							autoComplete="new-password"
							value={password}
							disabled={!running || busy}
							onChange={(event) => setPassword(event.target.value)}
						/>
					</Field>
					{!running ? <p className="dim t12">Start {m.name} first.</p> : null}
					<div>
						<Button
							type="submit"
							variant="primary"
							size="sm"
							loading={busy}
							disabled={!running}
						>
							Set up terminal access
						</Button>
					</div>
				</form>
			)}
		</Card>
	);
}
