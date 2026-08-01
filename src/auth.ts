export function parseApiKeys(value: string | undefined): Set<string> {
  return new Set((value || "").split(",").map((key) => key.trim()).filter(Boolean));
}

export function isAuthorized(keys: Set<string>, suppliedKey: string | undefined): boolean {
  return keys.size > 0 && suppliedKey !== undefined && keys.has(suppliedKey);
}

export function isSafeAccountId(accountId: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(accountId);
}
