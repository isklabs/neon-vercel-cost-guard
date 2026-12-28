// Drop-in shared circuit breaker for Neon Postgres quota/suspension errors
// (SQLSTATE 53000 / HTTP 402 / "exceeded the quota").
//
// Why this matters:
// Next.js `unstable_cache` does NOT cache rejected promises. During a Neon
// quota lockout, every request to a cached listing/PDP/feed re-hits Postgres
// and amplifies error volume unless guarded by a per-instance cooldown.

const DEFAULT_COOLDOWN_MS = 5 * 60_000;
const QUOTA_ERROR_RE =
  /exceeded the quota|quota exceeded|SQLSTATE\s*53000|status\s*402|\b53000\b/i;

export const DB_READ_QUOTA_KEY = "neon-read";

const openUntilByKey = new Map<string, number>();

export function isNeonQuotaError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "object" && error !== null) {
    const code = "code" in error ? String(error.code ?? "") : "";
    const status = "status" in error ? Number(error.status) : NaN;
    if (code === "53000" || status === 402) return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return QUOTA_ERROR_RE.test(message);
}

export function isDbQuotaCircuitOpen(key: string, now = Date.now()): boolean {
  return now < (openUntilByKey.get(key) ?? 0);
}

export function openDbQuotaCircuit(
  key: string,
  error?: unknown,
  options?: { cooldownMs?: number; now?: number },
): void {
  const now = options?.now ?? Date.now();
  const cooldownMs = options?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  openUntilByKey.set(key, now + cooldownMs);
  console.warn(
    JSON.stringify({
      event: "db_quota_circuit_open",
      key,
      cooldownMs,
      ...(error !== undefined
        ? { error: error instanceof Error ? error.message : String(error) }
        : {}),
    }),
  );
}

export function clearDbQuotaCircuit(key: string): void {
  if (openUntilByKey.has(key)) openUntilByKey.delete(key);
}

export function resetQuotaCircuitBreaker(key?: string): void {
  if (key) openUntilByKey.delete(key);
  else openUntilByKey.clear();
}

export async function runNonCriticalDbWrite(
  key: string,
  work: () => Promise<unknown>,
  options?: { cooldownMs?: number; now?: number },
): Promise<{ ok: boolean; skipped?: "circuit_open" | "quota_error" }> {
  const now = options?.now ?? Date.now();
  if (isDbQuotaCircuitOpen(key, now)) {
    return { ok: false, skipped: "circuit_open" };
  }
  try {
    await work();
    clearDbQuotaCircuit(key);
    return { ok: true };
  } catch (error) {
    if (isNeonQuotaError(error)) {
      openDbQuotaCircuit(key, error, { cooldownMs: options?.cooldownMs, now });
      return { ok: false, skipped: "quota_error" };
    }
    throw error;
  }
}
