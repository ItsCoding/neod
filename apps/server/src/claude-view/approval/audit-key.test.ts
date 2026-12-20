import { describe, expect, it, vi } from "vitest";
import { AUDIT_KEY_NAME, type KeyVault, readAuditKey } from "./audit-key.js";

const vault = (over: Partial<KeyVault> = {}) => {
	const store = new Map<string, string>();
	const v: KeyVault = {
		available: true,
		has: (n) => store.has(n),
		get: (n) => {
			const value = store.get(n);
			return value === undefined ? null : { reveal: () => value };
		},
		put: vi.fn((n, value) => {
			store.set(n, value);
		}),
		...over,
	};
	return { v, store };
};

describe("readAuditKey", () => {
	it("makes the key once and keeps it", () => {
		const { v, store } = vault();
		const first = readAuditKey(v);
		expect(first).toHaveLength(32);
		expect(store.get(AUDIT_KEY_NAME)).toBe(first?.toString("hex"));
		expect(readAuditKey(v)?.equals(first as Buffer)).toBe(true);
		expect(v.put).toHaveBeenCalledTimes(1);
	});

	it("never replaces a stored key it cannot read right now", () => {
		const { v, store } = vault({
			get: () => {
				throw new Error("SQLITE_BUSY");
			},
		});
		store.set(AUDIT_KEY_NAME, "ab".repeat(32));
		expect(readAuditKey(v)).toBeUndefined();
		const gone = vault({ get: () => null });
		gone.store.set(AUDIT_KEY_NAME, "cd".repeat(32));
		expect(readAuditKey(gone.v)).toBeUndefined();
		expect(v.put).not.toHaveBeenCalled();
		expect(gone.v.put).not.toHaveBeenCalled();
		expect(gone.store.get(AUDIT_KEY_NAME)).toBe("cd".repeat(32));
	});

	it("gives no key without the vault, and none when it cannot be written", () => {
		expect(readAuditKey(vault({ available: false }).v)).toBeUndefined();
		expect(
			readAuditKey(
				vault({
					put: () => {
						throw new Error("read-only");
					},
				}).v,
			),
		).toBeUndefined();
	});
});
