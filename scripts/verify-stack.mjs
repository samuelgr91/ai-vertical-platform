const targets = [
  [
    "Core API",
    process.env.CORE_API_HEALTH_URL ?? "http://localhost:3000/api/health/ready",
  ],
  [
    "Worker",
    process.env.WORKER_HEALTH_URL ?? "http://localhost:9464/health/ready",
  ],
  [
    "AI Service",
    process.env.AI_HEALTH_URL ?? "http://localhost:8000/health/ready",
  ],
];

if (process.env.WEB_HEALTH_URL)
  targets.push(["Web", process.env.WEB_HEALTH_URL]);

let failed = false;
for (const [name, url] of targets) {
  const started = performance.now();
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    const elapsed = Math.round(performance.now() - started);
    if (!response.ok) {
      failed = true;
      console.error(`${name}: FAIL HTTP ${response.status} (${elapsed} ms)`);
    } else {
      console.log(`${name}: OK (${elapsed} ms)`);
    }
  } catch (error) {
    failed = true;
    const code = error instanceof Error ? error.name : "request_failed";
    console.error(`${name}: FAIL ${code}`);
  }
}

if (failed) process.exitCode = 1;
