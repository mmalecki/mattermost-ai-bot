import { createServer, type Server } from 'node:http';
import { collectDefaultMetrics, Counter, Gauge, Histogram, register } from '@prometheus-io/client';
import type { RunOutcome } from './agent.ts';
import { DURATION_BUCKETS, piMetrics } from './exporter.ts';

collectDefaultMetrics();

export const pi = piMetrics(register);

export const runs = new Counter({
  name: 'mattermost_ai_bot_runs_total',
  help: 'Runs of the agent in threads, by how they ended',
  labelNames: ['outcome'],
});
// From zero, so that the first failure counts as an increase.
for (const outcome of ['answered', 'cut_off', 'failed', 'no_answer', 'skipped']) runs.inc({ outcome }, 0);

const runDuration = new Histogram({
  name: 'mattermost_ai_bot_run_duration_seconds',
  help: 'How long runs took, from picking up the posts to posting the reply',
  buckets: DURATION_BUCKETS,
});

const runsInProgress = new Gauge({
  name: 'mattermost_ai_bot_runs_in_progress',
  help: 'Runs going on now. One that hangs shows up only here',
});

export const websocketConnected = new Gauge({
  name: 'mattermost_ai_bot_websocket_connected',
  help: "Whether the bot is connected to Mattermost's WebSocket, where posts come from",
});

/** Starts recording a run. Called with how it ended, or with nothing when there was nothing to run on. */
export function startRun(): (stop?: RunOutcome['stop']) => void {
  const stopTimer = runDuration.startTimer();
  runsInProgress.inc();
  return (stop) => {
    runsInProgress.dec();
    if (!stop) return;
    stopTimer();
    runs.inc({ outcome: stop.replace(' ', '_') });
  };
}

/** Serves the metrics at `/metrics` on `port`. Rejects when it can't listen there. */
export async function serveMetrics(port: number): Promise<Server> {
  const server = createServer(async (req, res) => {
    if (req.url !== '/metrics') return void res.writeHead(404).end();
    try {
      const body = await register.metrics();
      res.writeHead(200, { 'content-type': register.contentType }).end(body);
    } catch (error) {
      console.error('Collecting metrics failed:', error);
      res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, resolve));
  return server;
}
