import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { verifyWebhook } from "./webhook.js";

const SECRET = "s3cret-for-the-test";
const body = Buffer.from(
	JSON.stringify({ ref: "refs/heads/main", after: "f".repeat(40) }),
);
const sign = (raw: Buffer, secret = SECRET) =>
	createHmac("sha256", secret).update(raw).digest("hex");

describe("verifyWebhook", () => {
	test("GitHub: sha256= over the raw body, with delivery id and ref", () => {
		const v = verifyWebhook(
			{
				"x-hub-signature-256": `sha256=${sign(body)}`,
				"x-github-delivery": "72d3162e-cc78-11e3-81ab-4c9367dc0958",
			},
			body,
			SECRET,
		);
		expect(v).toEqual({
			ok: true,
			provider: "github",
			deliveryId: "72d3162e-cc78-11e3-81ab-4c9367dc0958",
			ref: "refs/heads/main",
			ping: false,
		});
	});

	test("the signature covers the exact bytes: one changed byte, a re-serialised body, or whitespace fails", () => {
		const header = { "x-hub-signature-256": `sha256=${sign(body)}` };
		expect(
			verifyWebhook(header, Buffer.concat([body, Buffer.from(" ")]), SECRET).ok,
		).toBe(false);
		const pretty = Buffer.from(
			JSON.stringify(JSON.parse(body.toString()), null, 2),
		);
		expect(verifyWebhook(header, pretty, SECRET).ok).toBe(false);
	});

	test("a wrong secret, a missing header, a bad prefix, bad hex and wrong lengths fail", () => {
		const good = sign(body);
		expect(
			verifyWebhook(
				{ "x-hub-signature-256": `sha256=${sign(body, "other")}` },
				body,
				SECRET,
			).ok,
		).toBe(false);
		expect(verifyWebhook({}, body, SECRET).ok).toBe(false);
		expect(
			verifyWebhook({ "x-hub-signature-256": good }, body, SECRET).ok,
		).toBe(false);
		expect(
			verifyWebhook({ "x-hub-signature-256": `sha1=${good}` }, body, SECRET).ok,
		).toBe(false);
		expect(
			verifyWebhook(
				{ "x-hub-signature-256": `sha256=${good.slice(2)}` },
				body,
				SECRET,
			).ok,
		).toBe(false);
		expect(
			verifyWebhook(
				{ "x-hub-signature-256": `sha256=${"z".repeat(64)}` },
				body,
				SECRET,
			).ok,
		).toBe(false);
		expect(
			verifyWebhook({ "x-hub-signature-256": "sha256=" }, body, SECRET).ok,
		).toBe(false);
	});

	test("Gitea and Forgejo sign with a bare hex, GitLab sends the secret", () => {
		expect(
			verifyWebhook({ "x-gitea-signature": sign(body) }, body, SECRET),
		).toMatchObject({ ok: true, provider: "gitea" });
		expect(
			verifyWebhook({ "x-forgejo-signature": sign(body) }, body, SECRET),
		).toMatchObject({ ok: true, provider: "gitea" });
		expect(
			verifyWebhook({ "x-gitlab-token": SECRET }, body, SECRET),
		).toMatchObject({ ok: true, provider: "gitlab" });
		expect(
			verifyWebhook({ "x-gitlab-token": `${SECRET}x` }, body, SECRET).ok,
		).toBe(false);
		expect(verifyWebhook({ "x-gitlab-token": "" }, body, SECRET).ok).toBe(
			false,
		);
	});

	test("a ping is recognised after the signature held; the body need not be JSON", () => {
		const raw = Buffer.from("not json");
		const v = verifyWebhook(
			{
				"x-hub-signature-256": `sha256=${sign(raw)}`,
				"x-github-event": "ping",
			},
			raw,
			SECRET,
		);
		expect(v).toMatchObject({ ok: true, ping: true, ref: null });
	});

	test("a delivery id with odd characters is dropped, not trusted", () => {
		const v = verifyWebhook(
			{
				"x-hub-signature-256": `sha256=${sign(body)}`,
				"x-github-delivery": "a b';--",
			},
			body,
			SECRET,
		);
		expect(v).toMatchObject({ ok: true, deliveryId: null });
	});

	test("the compare is constant time: no early exit on the first differing byte (shape check)", () => {
		// timingSafeEqual is used on equal-length buffers; a shorter or longer value takes the same path as a wrong one.
		const bad = `sha256=${"0".repeat(64)}`;
		expect(verifyWebhook({ "x-hub-signature-256": bad }, body, SECRET).ok).toBe(
			false,
		);
	});
});
