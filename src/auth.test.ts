import { describe, expect, it } from "vitest";

import { isAuthorized, isSafeAccountId, parseApiKeys } from "./auth.js";

describe("API key authentication", () => {
  it("accepts only configured keys", () => {
    const keys = parseApiKeys("one, two");
    expect(isAuthorized(keys, "one")).toBe(true);
    expect(isAuthorized(keys, "two")).toBe(true);
    expect(isAuthorized(keys, "wrong")).toBe(false);
    expect(isAuthorized(keys, undefined)).toBe(false);
  });

  it("requires at least one configured key", () => {
    expect(isAuthorized(parseApiKeys(""), "one")).toBe(false);
  });
});

describe("account session identifiers", () => {
  it("accepts database-namespaced account ids only", () => {
    expect(isSafeAccountId("odoo_prod_12")).toBe(true);
    expect(isSafeAccountId("alitec-production7-3843112_2")).toBe(true);
    expect(isSafeAccountId("../escape")).toBe(false);
    expect(isSafeAccountId("account/12")).toBe(false);
  });
});
