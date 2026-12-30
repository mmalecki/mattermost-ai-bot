// Prometheus metrics of pi, for programs that embed it: its model and tool calls, across all their
// sessions. Knows nothing of the bot, so that it can become a package of its own.
import type { Usage } from '@earendil-works/pi-ai';
import type { ExtensionFactory, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Counter, Histogram, type Registry } from '@prometheus-io/client';

/** From quick tools to slow models, in seconds. */
export const DURATION_BUCKETS = [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600];

type Models = Pick<ModelRuntime, 'streamSimple' | 'generateImages' | 'classify'>;

/** Registers the metrics in `registry`. Made once, and shared by every session. */
export function piMetrics(registry: Registry) {
  const registers = [registry];
  const modelCalls = new Counter({
    name: 'pi_model_calls_total',
    help: "Model calls, retries and pi's cache warming included, by pi's stop reason",
    labelNames: ['provider', 'model', 'stop_reason'],
    registers,
  });
  const modelDuration = new Histogram({
    name: 'pi_model_call_duration_seconds',
    help: 'How long model calls took, failed ones included',
    labelNames: ['provider', 'model'],
    buckets: DURATION_BUCKETS,
    registers,
  });
  const tokens = new Counter({
    name: 'pi_model_tokens_total',
    help: 'Tokens used, as providers report them. Input excludes cached tokens',
    labelNames: ['provider', 'model', 'type'],
    registers,
  });
  const cost = new Counter({
    name: 'pi_model_cost_dollars_total',
    help: 'Cost of model calls in US dollars, at the prices pi has. Absent for models without one',
    labelNames: ['provider', 'model'],
    registers,
  });
  const toolCalls = new Counter({
    name: 'pi_tool_calls_total',
    help: 'Tool calls, those from codemode scripts included. Rejected ones never ran: blocked, or with a wrong name or arguments',
    labelNames: ['tool', 'status'],
    registers,
  });
  const toolDuration = new Histogram({
    name: 'pi_tool_call_duration_seconds',
    help: 'How long tool calls that ran took, failed ones included',
    labelNames: ['tool'],
    buckets: DURATION_BUCKETS,
    registers,
  });

  /** Records a call to `model` once it's over. */
  function observe(model: { provider: string; id: string }, call: Promise<{ stopReason: string; usage?: Usage }>): void {
    const labels = { provider: model.provider, model: model.id };
    const stopTimer = modelDuration.startTimer(labels);
    // From zero, so that the first failure counts as an increase.
    modelCalls.inc({ ...labels, stop_reason: 'error' }, 0);
    call
      .then(({ stopReason, usage }) => {
        stopTimer();
        modelCalls.inc({ ...labels, stop_reason: stopReason });
        if (!usage) return;
        tokens.inc({ ...labels, type: 'input' }, usage.input);
        tokens.inc({ ...labels, type: 'output' }, usage.output);
        tokens.inc({ ...labels, type: 'cache_read' }, usage.cacheRead);
        tokens.inc({ ...labels, type: 'cache_write' }, usage.cacheWrite);
        // Zero for a model without prices.
        if (usage.cost.total) cost.inc(labels, usage.cost.total);
      })
      // @prometheus-io/client throws on values a counter can't take, which is no reason to end the program.
      .catch((error: unknown) => console.error(`Recording a call to ${model.provider}/${model.id} failed:`, error));
  }

  return {
    /**
     * Records the calls sessions make through `models`: the agent's, and those of compaction, tools and
     * codemode scripts, which pi's extension events leave out. Not those a program makes itself with
     * `stream`, `complete` or their deferred kin. One made to a virtual model outside the agent loop
     * counts for the model it's routed to, too.
     */
    instrument(models: Models): void {
      const streamSimple = models.streamSimple.bind(models);
      const generateImages = models.generateImages.bind(models);
      const classify = models.classify.bind(models);
      models.streamSimple = (model, context, options) => {
        const stream = streamSimple(model, context, options);
        observe(model, stream.result());
        return stream;
      };
      models.generateImages = (model, context, options) => {
        const call = generateImages(model, context, options);
        observe(model, call);
        return call;
      };
      models.classify = (model, context, options) => {
        const call = classify(model, context, options);
        observe(model, call);
        return call;
      };
    },

    /** The extension that records a session's tool calls. */
    tools: ((pi) => {
      pi.on('tool_execution_end', ({ toolName, isError, durationMs }) => {
        // Models make names up, and each would be a time series of its own.
        const tool = pi.getAllTools().some(({ name }) => name === toolName) ? toolName : 'unknown';
        // pi gives no duration for a call that never ran.
        if (durationMs === undefined) return toolCalls.inc({ tool, status: 'rejected' });
        toolCalls.inc({ tool, status: 'error' }, isError ? 1 : 0);
        if (!isError) toolCalls.inc({ tool, status: 'ok' });
        toolDuration.observe({ tool }, durationMs / 1000);
      });
    }) satisfies ExtensionFactory,
  };
}
