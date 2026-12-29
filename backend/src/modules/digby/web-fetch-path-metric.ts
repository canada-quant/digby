/**
 * Shared `web_fetch_path` loop-metric writer leaf so `plain-http-scrape.ts`
 * and `mcp-search.ts` can record fetch-path telemetry without circular imports.
 */
export function recordWebFetchPath(toolName: string, meta: Record<string, unknown>, ms: number): void {
  void import('./platform/loop-metrics.service')
    .then((m) => m.recordLoopMetric({ kind: 'web_fetch_path', value: ms, meta: { tool: toolName, ...meta } }))
    .catch(() => {});
}
