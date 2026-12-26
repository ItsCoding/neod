import {
	BaseDomain,
	CloudflareToken,
	DEFAULT_SUB,
	GatewayLabel,
	type GatewayStatus,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { trpcClient } from "@/lib/trpc";
import { useFollowing } from "@/lib/use-following";
import { errorText } from "../format";
import { gatewayKey } from "./queries";
import type { TokenCheck } from "./TokenField";

/**
 * The state behind the base domain, sub-domain and token inputs of the gateway card and of the setup step. The token is
 * kept here only until it is sent: `check` and `save` both clear it from state when they are done with it (a check keeps
 * nothing of it but the zone it was valid for), and nothing writes it to storage, a log or the query cache.
 */
export function useNamesForm(initial?: { base: string; sub: string } | null) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	// Names changed elsewhere show in the fields that were not typed in.
	const form = useFollowing({
		base: initial?.base ?? "",
		sub: initial?.sub ?? DEFAULT_SUB,
	});
	const { base, sub } = form.value;
	const setBase = (next: string) => form.set((v) => ({ ...v, base: next }));
	const setSub = (next: string) => form.set((v) => ({ ...v, sub: next }));
	const [token, setToken] = useState("");
	const [check, setCheck] = useState<TokenCheck>({ state: "idle" });
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string>();

	const namesError = (): string | undefined => {
		if (!BaseDomain.safeParse(base.trim()).success)
			return "Enter the domain you own, for example example.org.";
		if (!GatewayLabel.safeParse(sub.trim()).success)
			return "The sub-domain is one label: lower-case letters, digits and dashes.";
		return undefined;
	};
	const tokenError = (): string | undefined =>
		CloudflareToken.safeParse(token).success
			? undefined
			: "That does not look like a Cloudflare API token.";

	const test = async () => {
		const problem = namesError() ?? tokenError();
		if (problem) {
			setCheck({ state: "error", message: problem });
			return;
		}
		setCheck({ state: "checking" });
		try {
			const { zone } = await retryAfterConfirm(() =>
				trpcClient.network.gateway.checkToken.mutate({
					base: base.trim(),
					token,
				}),
			);
			setCheck({ state: "ok", zone });
		} catch (cause) {
			setCheck(
				cause instanceof ConfirmCancelledError
					? { state: "idle" }
					: { state: "error", message: errorText(cause) },
			);
		}
	};

	/** Saves the names (and the token when one was typed); resolves with the new status, or undefined when it failed. */
	const save = async (): Promise<GatewayStatus | undefined> => {
		setError(undefined);
		const problem = namesError() ?? (token ? tokenError() : undefined);
		if (problem) {
			setError(problem);
			return undefined;
		}
		setSaving(true);
		try {
			const names = { base: base.trim(), sub: sub.trim() };
			const status = await retryAfterConfirm(() =>
				trpcClient.network.gateway.configure.mutate(
					token ? { names, token } : { names },
				),
			);
			// Sent: forget it.
			setToken("");
			setCheck({ state: "idle" });
			form.saved(form.value, status.names ?? form.value);
			queryClient.setQueryData(gatewayKey, status);
			return status;
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError)) setError(errorText(cause));
			return undefined;
		} finally {
			setSaving(false);
		}
	};

	return {
		base,
		setBase,
		sub,
		setSub,
		token,
		setToken: (value: string) => {
			setToken(value);
			setCheck({ state: "idle" });
		},
		check,
		test,
		save,
		saving,
		error,
		meanwhile: form.meanwhile,
		load: form.load,
	};
}
