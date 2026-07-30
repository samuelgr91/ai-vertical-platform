const url =
  process.env.POINT14_LOAD_URL ?? "http://localhost:3000/api/health/live";
const total = Number(process.env.POINT14_LOAD_REQUESTS ?? "200");
const concurrency = Number(process.env.POINT14_LOAD_CONCURRENCY ?? "20");
const maxP95 = Number(process.env.POINT14_MAX_P95_MS ?? "1000");

if (
  !Number.isInteger(total) ||
  total < 1 ||
  !Number.isInteger(concurrency) ||
  concurrency < 1
) {
  throw new Error(
    "POINT14_LOAD_REQUESTS and POINT14_LOAD_CONCURRENCY must be positive integers",
  );
}

const latencies = [];
let failures = 0;
let cursor = 0;

async function runner() {
  while (true) {
    const index = cursor++;
    if (index >= total) return;
    const started = performance.now();
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) failures += 1;
    } catch {
      failures += 1;
    } finally {
      latencies.push(performance.now() - started);
    }
  }
}

await Promise.all(
  Array.from({ length: Math.min(concurrency, total) }, () => runner()),
);
latencies.sort((a, b) => a - b);
const percentile = (ratio) =>
  Math.round(
    latencies[
      Math.min(latencies.length - 1, Math.ceil(latencies.length * ratio) - 1)
    ],
  );
const result = {
  requests: total,
  concurrency,
  failures,
  p50Ms: percentile(0.5),
  p95Ms: percentile(0.95),
  p99Ms: percentile(0.99),
};
console.log(JSON.stringify(result));
if (failures > 0 || result.p95Ms > maxP95) process.exitCode = 1;
