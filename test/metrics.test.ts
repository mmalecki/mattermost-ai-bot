import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { serveMetrics, startRun } from '../src/metrics.ts';

test('serves the metrics at /metrics, with every way a run can end from zero', async (t) => {
  const server = await serveMetrics(0);
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const scrape = async () => (await fetch(`${url}/metrics`)).text();

  const endRun = startRun();
  const during = await scrape();
  assert.match(during, /^mattermost_ai_bot_runs_in_progress 1$/m);
  assert.match(during, /^mattermost_ai_bot_runs_total\{outcome="failed"\} 0$/m);
  assert.match(during, /^process_start_time_seconds /m);

  endRun('failed');
  // One that found nothing to run on isn't a run.
  startRun()();
  const after = await scrape();
  assert.match(after, /^mattermost_ai_bot_runs_in_progress 0$/m);
  assert.match(after, /^mattermost_ai_bot_runs_total\{outcome="failed"\} 1$/m);
  assert.match(after, /^mattermost_ai_bot_run_duration_seconds_count 1$/m);

  assert.equal((await fetch(url)).status, 404);
});

test("rejects when the port is taken, so the bot doesn't start without its metrics", async (t) => {
  const server = await serveMetrics(0);
  t.after(() => server.close());
  await assert.rejects(serveMetrics((server.address() as AddressInfo).port), /EADDRINUSE/);
});
