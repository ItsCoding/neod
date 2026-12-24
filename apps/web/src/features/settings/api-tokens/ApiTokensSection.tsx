import type { ApiTokenView } from "@neo/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import type { MenuItem } from "@/components/ui/menu";
import { SectionHead } from "@/components/ui/page-header";
import { type Column, ResponsiveTable, Tile } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import { useRetryAfterConfirm } from "@/features/auth/ConfirmDialog";
import { useFeatures } from "@/lib/features";
import { trpcClient } from "@/lib/trpc";
import { errorText, timeAgo } from "../format";
import { SettingsHead } from "../SettingsHead";
import "../settings.css";
import { CreateTokenDialog } from "./CreateTokenDialog";
import { ceilingLabel, dateText } from "./labels";
import { API_TOKENS_QUERY_KEY } from "./queries";
import { TokenCallsDialog } from "./TokenCallsDialog";

const shownPrefix = (token: ApiTokenView) => `neo_${token.prefix}…`;

const expiryText = (token: ApiTokenView) =>
	token.expiresAt === null ? "Never" : dateText(token.expiresAt);

const lastUsedText = (token: ApiTokenView) =>
	token.lastUsedAt === null
		? "Never"
		: `${timeAgo(token.lastUsedAt)}${token.lastSource ? ` · ${token.lastSource}` : ""}`;

/** The badge of a token that is no longer usable; nothing for an active one. */
function StateBadge({ token }: { token: ApiTokenView }): ReactNode {
	if (token.state === "expired")
		return (
			<Badge kind="warn" sq>
				Expired
			</Badge>
		);
	if (token.state === "revoked")
		return (
			<Badge kind="neutral" sq>
				Revoked
			</Badge>
		);
	return null;
}

const COLUMNS: Column<ApiTokenView>[] = [
	{
		key: "name",
		label: "Token",
		render: (token) => (
			<div className="cell-name">
				<Tile icon="key" />
				<div className="name-2">
					<b>{token.name}</b>
					<span className="mono">{shownPrefix(token)}</span>
				</div>
			</div>
		),
	},
	{
		key: "ceiling",
		label: "Ceiling",
		width: "100px",
		render: (token) => (
			<span className="t13">{ceilingLabel(token.ceiling)}</span>
		),
	},
	{
		key: "shell",
		label: "Shell",
		width: "70px",
		render: (token) => (
			<span className="t13">{token.allowShell ? "Yes" : "No"}</span>
		),
	},
	{
		key: "expires",
		label: "Expires",
		width: "150px",
		render: (token) =>
			token.state === "active" ? (
				<span className="t13">{expiryText(token)}</span>
			) : (
				<StateBadge token={token} />
			),
	},
	{
		key: "lastUsed",
		label: "Last used",
		width: "190px",
		render: (token) => <span className="t12 muted">{lastUsedText(token)}</span>,
	},
];

/**
 * Settings > API tokens: the tokens Claude Code uses to reach neo over MCP. Making one asks for the password and a code first (the
 * confirm dialog). A token is shown once, when it is made. Its calls work while the owner is signed in on any network.
 */
export function ApiTokensPage() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const retryAfterConfirm = useRetryAfterConfirm();
	// /mcp is part of the Assistant. The page stays (a token can still be revoked, and the expiry notices link here); it says so.
	const features = useFeatures();
	const assistantOff =
		features !== undefined && !features.includes("assistant");
	const [creating, setCreating] = useState(false);
	const [revoking, setRevoking] = useState<ApiTokenView>();
	const [viewing, setViewing] = useState<ApiTokenView>();
	const tokens = useQuery({
		queryKey: API_TOKENS_QUERY_KEY,
		queryFn: () => trpcClient.apiTokens.list.query(),
	});

	const menu = (token: ApiTokenView): MenuItem[] => [
		{
			label: "View calls",
			icon: "list",
			onSelect: () => setViewing(token),
		},
		...(token.state === "revoked"
			? []
			: ([
					{ divider: true },
					{
						label: "Revoke…",
						icon: "trash",
						danger: true,
						onSelect: () => setRevoking(token),
					},
				] satisfies MenuItem[])),
	];

	let body: ReactNode;
	if (tokens.isPending) body = <Skeleton kind="rows" lines={2} />;
	else if (tokens.isError)
		body = (
			<Banner kind="error" title="Could not load the tokens">
				{errorText(tokens.error)}
			</Banner>
		);
	else
		body = (
			<ResponsiveTable
				columns={COLUMNS}
				rows={tokens.data}
				rowKey={(token) => token.id}
				menu={menu}
				menuLabel={(token) => `More actions for ${token.name}`}
				lead={() => <Tile icon="key" />}
				title={(token) => token.name}
				sub={(token) => (
					<>
						<span>
							{shownPrefix(token)} · {ceilingLabel(token.ceiling)} · Shell{" "}
							{token.allowShell ? "yes" : "no"}
						</span>
						<br />
						<span>
							Expires {expiryText(token)} · Last used {lastUsedText(token)}
						</span>
					</>
				)}
				trail={(token) => <StateBadge token={token} />}
				empty={
					<Empty
						icon="key"
						title="No API tokens"
						text="Make a token to let Claude Code on your computer use neod over MCP."
					/>
				}
			/>
		);

	return (
		<div className="set">
			<SettingsHead
				current="api-tokens"
				subtitle="Let Claude Code on another computer use neod, with a token that has a ceiling."
			/>
			<div className="set-sections">
				{assistantOff ? (
					<Banner kind="warn" title="The Assistant is off">
						/mcp is served only while the Assistant is on.
					</Banner>
				) : null}
				<section>
					<SectionHead
						title="Tokens"
						desc="A token may run the Assistant's tools up to its ceiling. Its calls work only while you are signed in to neod, on any network."
						actions={
							<Button
								size="sm"
								variant="primary"
								icon="plus"
								onClick={() => setCreating(true)}
							>
								New token
							</Button>
						}
					/>
					{body}
				</section>
			</div>
			{creating ? (
				<CreateTokenDialog onClose={() => setCreating(false)} />
			) : null}
			{viewing ? (
				<TokenCallsDialog
					token={viewing}
					onClose={() => setViewing(undefined)}
				/>
			) : null}
			{revoking ? (
				<ConfirmDialog
					open
					danger
					title={`Revoke ${revoking.name}?`}
					message="Claude Code can no longer use this token. This cannot be undone; make a new token to give access again."
					confirmLabel="Revoke token"
					onConfirm={async () => {
						await retryAfterConfirm(() =>
							trpcClient.apiTokens.revoke.mutate({ id: revoking.id }),
						);
						await queryClient.invalidateQueries({
							queryKey: API_TOKENS_QUERY_KEY,
						});
						toast(`Token ${revoking.name} revoked`, { kind: "success" });
					}}
					onOpenChange={(open) => {
						if (!open) setRevoking(undefined);
					}}
				/>
			) : null}
		</div>
	);
}
