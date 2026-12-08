/**
 * Server-side egress savings that are invisible to clients: no protocol change, works with released
 * CLIs and apps. On by default; `HAPPIER_EGRESS_SAVINGS=0` turns them all off (rollback and A/B checks).
 */
export function isEgressSavingsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return (env.HAPPIER_EGRESS_SAVINGS ?? "").trim() !== "0";
}
