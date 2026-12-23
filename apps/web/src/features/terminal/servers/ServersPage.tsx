import type { SshServerView } from "@neo/shared";
import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Kebab } from "@/components/ui/menu";
import { PageHeader } from "@/components/ui/page-header";
import { StatusDot } from "@/components/ui/status-dot";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { useAppHost } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";
import { errorText, isConfirmCancelled } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { FILES_LATER } from "../files-access";
import { useTerminalWindow } from "../useTerminalWindow";
import { AddServerSheet } from "./AddServerSheet";
import { useNow, useRefreshServers, useServers } from "./queries";
import { RemoveServerDialog } from "./RemoveServerDialog";
import { ServerDetails } from "./ServerDetails";
import { type ServerButton, serverState } from "./server-state";
import { addressOf, sessionsText } from "./words";
import "@/components/box-chip.css";
import "./servers.css";

/** The saved ssh servers (`/terminal/servers`): the list, one server's details (`?server=`) and Add (`?add=true`). */
export function ServersPage({
	selected,
	add = false,
}: {
	selected?: string;
	add?: boolean;
}) {
	const go = useGo();
	const win = useTerminalWindow();
	const toast = useToast();
	const retry = useRetryAfterConfirm();
	const refresh = useRefreshServers();
	const host = useAppHost();
	const now = useNow();
	const features = useFeatures();
	const off = features !== undefined && !features.includes("terminal.servers");
	const query = useServers(!off);
	const [removing, setRemoving] = useState<SshServerView>();
	const servers = query.data ?? [];
	const open = servers.find((s) => s.id === selected);

	const list = () => go(win.href("/terminal/servers"));
	const details = (id: string) =>
		go(win.href(`/terminal/servers?server=${id}`));
	const adding = () => go(win.href("/terminal/servers?add=true"));

	const openSession = (server: SshServerView) =>
		void trpcClient.terminal.sessions.create
			.mutate({ target: server.id, name: server.name.slice(0, 60) })
			.then(
				(session) => go(win.href(`/terminal/${session.id}`)),
				(error: unknown) => {
					toast.error("The session was not opened", error);
					void refresh();
				},
			);

	const test = async (server: SshServerView) => {
		const busy = toast(`Testing ${server.name}…`, { kind: "busy" });
		try {
			const result = await trpcClient.sshServers.test.mutate({ id: server.id });
			busy.update(
				result.ok
					? `neod signed in to ${server.name}`
					: `${server.name}: the test did not pass`,
				result.ok
					? {
							kind: "success",
							sub: [
								result.system,
								`tmux ${result.tmux ? "yes" : "no"}`,
								`SFTP ${result.sftp ? "yes" : "no"}`,
							]
								.filter(Boolean)
								.join(" · "),
						}
					: { kind: "error", sub: result.error ?? undefined },
			);
		} catch (error) {
			busy.update("The test did not run", {
				kind: "error",
				sub: errorText(error),
			});
		}
		void refresh();
	};

	const retryPassword = async (server: SshServerView, subject: string) => {
		// the password that will be sent is the one of the server the mark is on: the jump host's, when it is its own
		const whose = servers.find((s) => s.id === subject) ?? server;
		try {
			await retry(
				() => trpcClient.sshServers.retryPassword.mutate({ id: server.id }),
				{ summary: [`Try the saved password of ${whose.name} again`] },
			);
			toast("The saved password is tried at the next login", {
				kind: "success",
			});
		} catch (error) {
			if (!isConfirmCancelled(error)) toast.error("Not done", error);
		}
		void refresh();
	};

	const button = (
		server: SshServerView,
		subject: string,
		kind: ServerButton,
		main: boolean,
	) => {
		const variant = main ? ("primary" as const) : undefined;
		switch (kind) {
			case "open":
				return (
					<Button
						key={kind}
						size="sm"
						variant={variant}
						onClick={() => openSession(server)}
					>
						Open session
					</Button>
				);
			case "files":
				return (
					<Button key={kind} size="sm" disabledReason={FILES_LATER}>
						Files
					</Button>
				);
			case "retry-password":
				return (
					<Button
						key={kind}
						size="sm"
						onClick={() => void retryPassword(server, subject)}
					>
						Try the saved password again
					</Button>
				);
			default:
				return (
					<Button
						key={kind}
						size="sm"
						variant={variant}
						onClick={() => details(subject)}
					>
						{
							{
								"set-up-key": "Set up key",
								"review-host-key": "Review host key",
								"choose-key": "Choose a key",
								"enter-password": "Enter the password",
							}[kind]
						}
					</Button>
				);
		}
	};

	const reached = servers.filter(
		(s) => serverState(s, servers, now).condition === "reached",
	).length;
	const lead = `${servers.length} saved · ${reached} reached. neod keeps their keys and opens sessions and files on them for you.`;
	const addButton = (
		<Button variant="primary" icon="plus" onClick={adding}>
			Add a server
		</Button>
	);

	useScreen(
		host
			? {
					title: "Servers",
					subtitle:
						host.kind === "phone" ? `${servers.length} saved` : undefined,
					actions:
						host.kind === "phone"
							? [
									{
										id: "add-server",
										label: "Add a server",
										icon: "plus",
										onSelect: adding,
									},
								]
							: [],
				}
			: null,
	);

	if (off)
		return (
			<Empty
				icon="server"
				title="Saved servers are switched off"
				text="The feature terminal.servers is not switched on for this neod."
			/>
		);

	return (
		<section className="srv-page" aria-label="Servers">
			{host?.kind === "phone" ? null : (
				<PageHeader
					title="Servers"
					subtitle={servers.length ? lead : undefined}
					primary={servers.length ? addButton : undefined}
				/>
			)}
			{query.isPending ? <Skeleton lines={4} /> : null}
			{query.isError ? (
				<Banner kind="error" title="Servers could not be loaded">
					{errorText(query.error)}
				</Banner>
			) : null}
			{query.data && servers.length === 0 ? (
				<Empty
					icon="server"
					title="No servers yet"
					text="Save the servers you reach over ssh. neod keeps their keys and opens sessions and files on them for you."
					actions={addButton}
				/>
			) : null}
			{servers.length ? (
				<>
					<ul className="srv-list">
						{servers.map((server) => {
							const state = serverState(server, servers, now);
							const via = servers.find((s) => s.id === server.jumpId);
							return (
								<li
									key={server.id}
									className="srv-item"
									data-state={state.condition}
									data-c={server.colour}
								>
									<i className="bx-dot" />
									<div className="srv-what">
										<div className="srv-title">
											<button
												type="button"
												className="srv-name"
												onClick={() => details(server.id)}
											>
												{server.name}
											</button>
											{via ? (
												<span className="srv-pill">via {via.name}</span>
											) : null}
											{server.group ? (
												<span className="srv-pill">{server.group}</span>
											) : null}
											<span className="srv-pill">
												{server.signIn.kind === "key" ? "key" : "password"}
											</span>
										</div>
										<code className="srv-addr">{addressOf(server)}</code>
										<span className="srv-state">
											<StatusDot kind={state.dot} />
											<span>
												{state.line}
												<span className="dim">
													{" "}
													· {sessionsText(server.sessions)}
												</span>
											</span>
										</span>
									</div>
									<div className="srv-buttons">
										{state.row.map((kind, i) =>
											button(server, state.subject, kind, i === 0),
										)}
										<Kebab
											label={`More actions for ${server.name}`}
											items={[
												{
													label: "Test",
													icon: "activity",
													onSelect: () => void test(server),
												},
												{
													label: "Edit",
													icon: "edit",
													onSelect: () => details(server.id),
												},
												{
													label: "Sign-in",
													icon: "key",
													onSelect: () => details(server.id),
												},
												{
													label: "Host key",
													icon: "shield",
													onSelect: () => details(server.id),
												},
												{
													label: "Remove",
													icon: "trash",
													danger: true,
													onSelect: () => setRemoving(server),
												},
											]}
										/>
									</div>
								</li>
							);
						})}
					</ul>
					<p className="dim srv-foot">
						Servers are not adopted: neod does not manage them. Backups of other
						servers are a separate list (Backups › Servers).
					</p>
				</>
			) : null}
			{open ? (
				<ServerDetails
					key={open.id}
					server={open}
					servers={servers}
					now={now}
					onClose={list}
					onOpen={details}
				/>
			) : null}
			{add && query.data ? (
				<AddServerSheet
					servers={servers}
					onClose={list}
					onOpenSession={openSession}
				/>
			) : null}
			{removing ? (
				<RemoveServerDialog
					server={removing}
					servers={servers}
					onClose={() => setRemoving(undefined)}
					onRemoved={() => setRemoving(undefined)}
				/>
			) : null}
		</section>
	);
}
