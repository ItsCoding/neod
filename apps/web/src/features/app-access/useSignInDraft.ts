import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import {
	ConfirmCancelledError,
	useConfirm,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { customAppsKey } from "@/features/desktop/apps-api";
import { refreshPublishing } from "@/features/docker/tunnel";
import { servicesKey } from "@/features/services/queries";
import { useGuests } from "@/features/settings/guests/queries";
import { errorText } from "@/lib/errors";
import { trpcClient } from "@/lib/trpc";
import {
	type Address,
	type Change,
	type Draft,
	draftOf,
	guestsReturn,
	isDirty,
	needsTick,
	openingLines,
	pathError,
	sameStored,
	signInChange,
} from "./model";
import { signInAddressKey, signInListKey } from "./queries";

export type SaveResult = "saved" | "unchanged" | "cancelled" | "stale";

export const STALE =
	"This address was changed somewhere else. Look again before you save.";

const FAILED = "The change did not apply. Try again.";

/** Before the address is known: nothing is chosen, and nothing can be saved. */
const BLANK: Draft = {
	auth: "none",
	passkeyOnly: false,
	tell: false,
	skipLan: false,
	phones: "none",
	paths: "",
	guests: [],
	vmOk: false,
};

/** `base` is what the screen started from; a save is only taken while the server still says the same. */
type State = { base: Address; draft: Draft };

/** The address changed under the screen: nothing is sent. */
class Moved extends Error {
	constructor(readonly now: Address) {
		super(STALE);
		this.name = "Moved";
	}
}

/** A newer answer of the server: taken over unless the owner has changes of their own that it would replace. */
function follow(state: State | null, data: Address): State | null {
	if (!state || state.base.id !== data.id)
		return { base: data, draft: draftOf(data) };
	if (sameStored(state.base, data)) return { base: data, draft: state.draft };
	if (!isDirty(state.base, state.draft))
		return { base: data, draft: draftOf(data) };
	return state;
}

export type SignInDraft = ReturnType<typeof useSignInDraft>;

/**
 * The sign-in settings of one address as they are being edited, and the one way they are saved. `null`: there is no
 * address to read, and nothing is asked.
 */
export function useSignInDraft(id: string | null) {
	const routeId = id ?? "";
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const { requestConfirm } = useConfirm();
	const query = useQuery({
		queryKey: signInAddressKey(routeId),
		queryFn: (): Promise<Address> =>
			trpcClient.network.gateway.route.get.query({ id: routeId }),
		enabled: id !== null,
		staleTime: 0,
		refetchOnMount: "always",
	});
	const [state, setState] = useState<State | null>(null);
	const [seen, setSeen] = useState<Address>();
	const [error, setError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [applying, setApplying] = useState(false);
	const running = useRef(false);

	if (query.data && query.data !== seen) {
		setSeen(query.data);
		setState((held) => follow(held, query.data as Address));
	}

	const address = state?.base;
	const draft = state?.draft ?? BLANK;
	// who can be chosen; only where the server says who an address has
	const guests = (useGuests(address?.guests !== undefined).data ?? []).filter(
		(g) => g.state !== "removed",
	);
	const guestNames = new Map(guests.map((g) => [g.id, g.displayName]));

	const read = () =>
		trpcClient.network.gateway.route.get.query({
			id: routeId,
		}) as Promise<Address>;

	const show = (now: Address) => {
		queryClient.setQueryData(signInAddressKey(routeId), now);
		setState({ base: now, draft: draftOf(now) });
	};

	/** Everything else that shows who may open this address. */
	const refresh = (a: Address) => {
		void queryClient.invalidateQueries({ queryKey: signInListKey });
		void queryClient.invalidateQueries({ queryKey: servicesKey });
		if (a.owner.kind === "stack")
			void refreshPublishing(queryClient, { stack: a.owner.id });
		if (a.owner.kind === "machine")
			void refreshPublishing(queryClient, { machine: a.owner.uuid });
		if (a.owner.kind === "app")
			void queryClient.invalidateQueries({ queryKey: customAppsKey });
	};

	const set = (patch: Partial<Draft>) => {
		setError(null);
		setState((held) =>
			held ? { base: held.base, draft: { ...held.draft, ...patch } } : held,
		);
	};

	const send = async (base: Address, wanted: Draft): Promise<SaveResult> => {
		const unchanged = async () => {
			const now = await read();
			if (!sameStored(base, now)) throw new Moved(now);
			return now;
		};
		let change: Change | null = null;
		try {
			change = signInChange(await unchanged(), wanted);
			if (!change) return "unchanged";
			const body = change;
			const summary = openingLines(base, wanted, {
				app: base.label,
				guests: guestNames,
			});
			let first = true;
			// guests who come back are in no rule the server asks for by itself in every case: asked here, before anything goes
			if (guestsReturn(base, wanted)) {
				await requestConfirm({ summary });
				first = false;
			}
			await retry(
				async () => {
					// the password step takes a while: looked at again before the next try
					if (!first) await unchanged();
					first = false;
					return trpcClient.network.gateway.route.set.mutate(body);
				},
				{ summary },
			);
		} catch (cause) {
			if (cause instanceof ConfirmCancelledError) return "cancelled";
			if (cause instanceof Moved) {
				show(cause.now);
				refresh(cause.now);
				setError(STALE);
				return "stale";
			}
			setError(errorText(cause, FAILED));
			// a change can be stored although the call failed ("saved, but not live"): the screen goes on from there
			const now = change ? await read().catch(() => null) : null;
			if (now) {
				queryClient.setQueryData(signInAddressKey(routeId), now);
				if (!isDirty(now, wanted)) setState({ base: now, draft: wanted });
				refresh(now);
			}
			return "cancelled";
		}
		const now = await read().catch(() => null);
		if (now) show(now);
		refresh(now ?? base);
		return "saved";
	};

	const save = async (): Promise<SaveResult> => {
		if (!state) return "unchanged";
		if (running.current) return "cancelled";
		setError(null);
		const problem = pathError(state.draft);
		if (problem) {
			setError(problem);
			return "cancelled";
		}
		if (needsTick(state.base, state.draft)) return "cancelled";
		running.current = true;
		setSaving(true);
		try {
			return await send(state.base, state.draft);
		} finally {
			running.current = false;
			setSaving(false);
		}
	};

	/** The gateway takes the whole stored configuration again: nothing of the draft goes with it. */
	const applyAgain = async () => {
		setApplying(true);
		setError(null);
		try {
			const result = await retry(() =>
				trpcClient.network.gateway.applyNow.mutate(),
			);
			if (!result.ok)
				setError(result.message ?? "The gateway did not take the change.");
		} catch (cause) {
			if (!(cause instanceof ConfirmCancelledError))
				setError(errorText(cause, FAILED));
		} finally {
			setApplying(false);
			if (state) refresh(state.base);
		}
	};

	return {
		address,
		draft,
		set,
		guests,
		guestNames,
		dirty: state ? isDirty(state.base, state.draft) : false,
		needsTick: state ? needsTick(state.base, state.draft) : false,
		error,
		save,
		/** Why the settings could not be read. */
		loadError:
			!state && query.isError
				? errorText(query.error, "The sign-in settings could not be read.")
				: null,
		saving,
		applying,
		applyAgain,
	};
}
