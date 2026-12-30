import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AssistantImages, AssistantMessage, ImageApi, ImageModel } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, defineTool, type ExtensionFactory, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { Registry } from '@prometheus-io/client';
import { Type } from 'typebox';
import { piMetrics } from '../src/exporter.ts';

/** An OpenAI-compatible endpoint that gives `answers` in turn: tools to call, as names and arguments, text, or an HTTP error. */
async function fakeLlm(answers: ([name: string, args: string][] | string | number)[]) {
  const server = createServer((req, res) => {
    req.resume().on('end', () => {
      const answer = answers.shift() ?? 500;
      if (typeof answer === 'number') return res.writeHead(answer, { 'content-type': 'application/json' }).end('{"error":{"message":"no"}}');
      const delta = typeof answer === 'string' ? { content: answer } : { tool_calls: answer.map(([name, args], index) => ({ index, id: `c${index}`, type: 'function', function: { name, arguments: args } })) };
      const chunk = (choices: object[], extra = {}) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices, ...extra })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk([{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }]));
      res.write(chunk([{ index: 0, delta: {}, finish_reason: typeof answer === 'string' ? 'stop' : 'tool_calls' }]));
      res.end(`${chunk([], { usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } })}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, close: () => server.close() };
}

const tool = (name: string, execute: () => string) =>
  defineTool({ name, label: name, description: name, parameters: Type.Object({ n: Type.Optional(Type.Number()) }), execute: async () => ({ content: [{ type: 'text', text: execute() }], details: {} }) });

const tools: ExtensionFactory = (pi) => {
  pi.registerTool(tool('works', () => 'done'));
  pi.registerTool(
    tool('breaks', () => {
      throw new Error('broken');
    }),
  );
  pi.registerTool(tool('forbidden', () => 'done'));
  pi.on('tool_call', ({ toolName }) => (toolName === 'forbidden' ? { block: true, reason: 'no' } : undefined));
};

/** The samples of the metric `name`, as Prometheus reads them, without their histogram buckets. */
async function samples(registry: Registry, name: string): Promise<string[]> {
  return (await registry.metrics()).split('\n').filter((line) => line.startsWith(name) && !line.includes('_bucket')).sort();
}

test("counts a session's model and tool calls, by how they ended", async (t) => {
  const llm = await fakeLlm([[['works', '{}'], ['breaks', '{}'], ['forbidden', '{}'], ['works', '{"n":"x"}'], ['made_up', '{}']], 'hello', 400]);
  t.after(llm.close);
  const dir = mkdtempSync(join(tmpdir(), 'pi-metrics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const models = [{ id: 'priced', contextWindow: 100_000, cost: { input: 1, output: 10, cacheRead: 0, cacheWrite: 0 } }];
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { local: { baseUrl: llm.url, api: 'openai-completions', apiKey: 'none', models } } }));
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: join(dir, 'models.json') });

  const registry = new Registry();
  const metrics = piMetrics(registry);
  metrics.instrument(modelRuntime);
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, extensionFactories: [tools, metrics.tools], noExtensions: true });
  await resourceLoader.reload();
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, model: modelRuntime.getModel('local', 'priced')!, modelRuntime, resourceLoader, noTools: 'builtin', sessionManager: SessionManager.inMemory(dir), settingsManager });
  await session.bindExtensions({});
  await session.prompt('hi');
  await session.prompt('and again');
  session.dispose();

  const model = 'provider="local",model="priced"';
  assert.deepEqual(await samples(registry, 'pi_model_calls_total'), [
    `pi_model_calls_total{${model},stop_reason="error"} 1`,
    `pi_model_calls_total{${model},stop_reason="stop"} 1`,
    `pi_model_calls_total{${model},stop_reason="toolUse"} 1`,
  ]);
  assert.ok((await samples(registry, 'pi_model_call_duration_seconds')).includes(`pi_model_call_duration_seconds_count{${model}} 3`));
  assert.deepEqual(await samples(registry, 'pi_model_tokens_total'), [
    `pi_model_tokens_total{${model},type="cache_read"} 0`,
    `pi_model_tokens_total{${model},type="cache_write"} 0`,
    `pi_model_tokens_total{${model},type="input"} 2000`,
    `pi_model_tokens_total{${model},type="output"} 200`,
  ]);
  assert.deepEqual(await samples(registry, 'pi_model_cost_dollars_total'), [`pi_model_cost_dollars_total{${model}} 0.004`]);
  assert.deepEqual(await samples(registry, 'pi_tool_calls_total'), [
    'pi_tool_calls_total{tool="breaks",status="error"} 1',
    'pi_tool_calls_total{tool="forbidden",status="rejected"} 1',
    'pi_tool_calls_total{tool="unknown",status="rejected"} 1',
    'pi_tool_calls_total{tool="works",status="error"} 0',
    'pi_tool_calls_total{tool="works",status="ok"} 1',
    'pi_tool_calls_total{tool="works",status="rejected"} 1',
  ]);
  // Only calls that ran took any time.
  assert.deepEqual((await samples(registry, 'pi_tool_call_duration_seconds_count')), ['pi_tool_call_duration_seconds_count{tool="breaks"} 1', 'pi_tool_call_duration_seconds_count{tool="works"} 1']);
});

test('counts calls made outside the agent loop, without a cost for models that have no price', async () => {
  const usage = { input: 5, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const models = {
    streamSimple: () => ({ result: async () => ({ stopReason: 'length', usage }) as AssistantMessage }),
    generateImages: async () => ({ stopReason: 'error' }) as AssistantImages,
    classify: async () => ({ stopReason: 'stop' }),
  } as unknown as Parameters<ReturnType<typeof piMetrics>['instrument']>[0];
  const registry = new Registry();
  piMetrics(registry).instrument(models);
  const model = (id: string) => ({ provider: 'p', id }) as never;
  await models.streamSimple(model('chat'), {} as never).result();
  assert.equal((await models.generateImages(model('image') as ImageModel<ImageApi>, { input: [] })).stopReason, 'error');
  await models.classify(model('classifier'), {} as never);

  assert.deepEqual(await samples(registry, 'pi_model_calls_total'), [
    'pi_model_calls_total{provider="p",model="chat",stop_reason="error"} 0',
    'pi_model_calls_total{provider="p",model="chat",stop_reason="length"} 1',
    'pi_model_calls_total{provider="p",model="classifier",stop_reason="error"} 0',
    'pi_model_calls_total{provider="p",model="classifier",stop_reason="stop"} 1',
    'pi_model_calls_total{provider="p",model="image",stop_reason="error"} 1',
  ]);
  assert.deepEqual(await samples(registry, 'pi_model_cost_dollars_total'), []);
});
