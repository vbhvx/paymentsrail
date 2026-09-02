/** In-process request metrics: counts by status class and latency percentiles over the last 2048 samples. */
type Route = { count: number; s2xx: number; s4xx: number; s5xx: number; samples: number[]; next: number };

const CAP = 2048;
const pct = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]! : 0);

export class Metrics {
  private routes = new Map<string, Route>();

  record(route: string, status: number, ms: number): void {
    let r = this.routes.get(route);
    if (!r) this.routes.set(route, (r = { count: 0, s2xx: 0, s4xx: 0, s5xx: 0, samples: [], next: 0 }));
    r.count++;
    if (status >= 500) r.s5xx++;
    else if (status >= 400) r.s4xx++;
    else r.s2xx++;
    if (r.samples.length < CAP) r.samples.push(ms);
    else r.samples[r.next++ % CAP] = ms;
  }

  snapshot() {
    return [...this.routes.entries()].map(([route, r]) => {
      const s = [...r.samples].sort((a, b) => a - b);
      return { route, count: r.count, s2xx: r.s2xx, s4xx: r.s4xx, s5xx: r.s5xx, p50_ms: +pct(s, 0.5).toFixed(1), p95_ms: +pct(s, 0.95).toFixed(1), p99_ms: +pct(s, 0.99).toFixed(1) };
    });
  }
}
