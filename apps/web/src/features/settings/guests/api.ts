import type { PersonState, RouteAuth } from "@neo/shared";
import { trpcClient } from "@/lib/trpc";

/*
 * TO BE REPLACED when the server part of the guests is merged: these are the shapes of `guests.*` as the report of that
 * work gives them (`GuestView`, `GuestAppChoice`, `GuestAdd`, `GuestLink`), written here because the calls do not exist
 * yet. Then: import the types from `@neo/shared`, call `trpcClient.guests` directly and delete this cast. The screens
 * have only been run against made-up answers.
 */

export type GuestView = {
	id: string;
	shortName: string;
	email: string;
	displayName: string;
	state: PersonState;
	createdAt: number;
	stateSince: number;
	/** Route ids. */
	apps: string[];
	inviteUntil: number | null;
	passkeys: {
		id: string;
		name: string;
		createdAt: number;
		lastUsedAt: number | null;
	}[];
	sessions: {
		grant: string;
		app: string;
		userAgent: string;
		network: string;
		since: number;
	}[];
};

export type GuestAppChoice = { id: string; label: string; auth: RouteAuth };

export type GuestAdd = {
	name: string;
	email: string;
	shortName: string;
	apps: string[];
};

export type GuestLink = { id: string; url: string; expiresAt: number };

type Ref = { id: string };
type Ok = { ok: true };
type Mutation<I, O = Ok> = { mutate(input: I): Promise<O> };

export type GuestsApi = {
	list: { query(): Promise<GuestView[]> };
	apps: { query(): Promise<GuestAppChoice[]> };
	add: Mutation<GuestAdd, GuestLink>;
	link: Mutation<Ref, GuestLink>;
	give: Mutation<Ref & { app: string }>;
	take: Mutation<Ref & { app: string }>;
	switchOn: Mutation<Ref>;
	switchOff: Mutation<Ref>;
	remove: Mutation<Ref>;
	undo: Mutation<Ref>;
	signOutEverywhere: Mutation<Ref>;
	signOutApp: Mutation<Ref & { grant: string }>;
	removePasskey: Mutation<Ref & { passkey: string }>;
};

export const guestsApi = (): GuestsApi =>
	(trpcClient as unknown as { guests: GuestsApi }).guests;
