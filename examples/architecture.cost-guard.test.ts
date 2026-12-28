// Template static architecture test (Vitest) to lock Neon + Vercel cost-guard
// invariants in CI so future PRs cannot silently regress bills or quotas.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("Neon + Vercel cost-guard invariants", () => {
  it("skips dependabot/* preview builds in scripts/vercel-ignore-build.sh", () => {
    const script = read("scripts/vercel-ignore-build.sh");
    expect(script).toContain("dependabot/*");
    expect(script).toMatch(/dependabot\/\*\)[\s\S]*?exit 0/);
  });

  it("keeps public storefront ISR TTL floors aligned with policy", () => {
    const floors: [string, number][] = [
      ["src/app/page.tsx", 3600],
      ["src/app/sitemap.ts", 21600],
    ];
    for (const [file, minSeconds] of floors) {
      const m = /export const revalidate\s*=\s*(\d+)/.exec(read(file));
      expect(m, `${file} must declare numeric revalidate`).not.toBeNull();
      expect(Number(m![1]), `${file} revalidate below ${minSeconds}s`).toBeGreaterThanOrEqual(
        minSeconds,
      );
    }
  });

  it("keeps the quota circuit cooldown at least 5 minutes", () => {
    const quota = read("src/lib/db-quota.ts");
    expect(quota).toMatch(/DEFAULT_COOLDOWN_MS\s*=\s*(?:5\s*\*\s*60_000|300_?000)/);
  });

  it("keeps /api/health/ping DB-free", () => {
    const ping = read("src/app/api/health/ping/route.ts");
    expect(ping).not.toMatch(/@\/lib\/db|@prisma\/client|prisma/);
    expect(ping).toContain("no-store");
  });
});
