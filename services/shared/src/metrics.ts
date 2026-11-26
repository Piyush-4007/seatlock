/**
 * Minimal CloudWatch Embedded Metric Format writer: one JSON log line becomes
 * metrics, with no SDK call and no extra dependency.
 */
export type Unit = 'Count' | 'Milliseconds' | 'None';

export function emitMetrics(
  dimensions: Record<string, string>,
  metrics: Record<string, { unit: Unit; values: number[] }>,
  namespace = 'Seatlock',
): void {
  const names = Object.keys(metrics).filter((n) => (metrics[n]?.values.length ?? 0) > 0);
  if (names.length === 0) return;
  const line: Record<string, unknown> = {
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: namespace,
          Dimensions: [Object.keys(dimensions)],
          Metrics: names.map((n) => ({ Name: n, Unit: metrics[n]!.unit })),
        },
      ],
    },
    ...dimensions,
  };
  for (const n of names) {
    const v = metrics[n]!.values;
    line[n] = v.length === 1 ? v[0] : v;
  }
  console.log(JSON.stringify(line));
}
