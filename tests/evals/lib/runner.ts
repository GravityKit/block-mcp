/**
 * AI eval + benchmark runner.
 *
 * Loads scenarios from tests/evals/scenarios/, runs each one through the
 * Claude Code CLI (`claude -p`) on the signed-in Claude account, never an API
 * key: the child env has ANTHROPIC_API_KEY removed, and a run fails if the
 * CLI reports any API key as its auth source.
 *
 * The model reaches our tool definitions through a small MCP server this
 * process hosts on 127.0.0.1 (Streamable HTTP), so tool calls dispatch
 * against the scenario's in-memory FixtureStore and the store can be graded
 * here afterwards by the scenario's assertion function.
 *
 * Output: a results JSON in tests/evals/results/ that gets committed so we
 * can track correctness + latency + token use over time.
 *
 * No live block-mcp server, no live WordPress. Pure local I/O once the fixture is saved.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { FixtureStore } from './fixture-store.js';
import { EVAL_TOOLS } from './tools.js';
import { SCENARIOS, type Scenario } from '../scenarios/index.js';

const MODEL = process.env.EVAL_MODEL ?? 'claude-haiku-4-5-20251001';
const MAX_TURNS = Number(process.env.EVAL_MAX_TURNS ?? '12');
/** Comma-separated scenario names; a partial run writes results/partial.json instead of baseline.json. */
const ONLY = process.env.EVAL_ONLY ? process.env.EVAL_ONLY.split(',') : null;
const FIXTURE_PATH = join(
  import.meta.dirname,
  '..',
  'fixtures',
  'gravitycalendar-creating-a-calendar.json',
);
const RESULTS_DIR = join(import.meta.dirname, '..', 'results');
const MCP_NAME = 'eval';
// An empty working directory, so no project CLAUDE.md or settings reach the model.
const CLAUDE_CWD = mkdtempSync(join(tmpdir(), 'block-mcp-eval-'));
const SYSTEM_PROMPT = 'You are a helpful assistant.';
// npm run and npx put every parent node_modules/.bin first on PATH, where an old claude-code package can shadow the
// real CLI, so skip those folders. CLAUDE_BIN overrides.
const CLAUDE_BIN =
  process.env.CLAUDE_BIN ||
  (process.env.PATH ?? '')
    .split(delimiter)
    .filter((dir) => dir && !dir.includes(`${sep}node_modules${sep}`))
    .map((dir) => join(dir, 'claude'))
    .find((p) => existsSync(p)) ||
  'claude';

interface RunOutput {
  scenario: string;
  passed: boolean;
  reason: string;
  turns: number;
  duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  usd: number;
  tool_calls: typeof FixtureStore.prototype.callCounts;
  finish_reason: string;
}

interface StreamEvent {
  type: string;
  subtype?: string;
  apiKeySource?: string;
  mcp_servers?: { name: string; status: string }[];
  is_error?: boolean;
  result?: string;
  num_turns?: number;
  stop_reason?: string | null;
  total_cost_usd?: number;
  usage?: Record<string, number>;
}

/** Serves EVAL_TOOLS over MCP, backed by `store`. Stateless: a fresh MCP server per HTTP request, one shared store. */
async function startToolServer(store: FixtureStore): Promise<{ url: string; close: () => Promise<void> }> {
  const tools = EVAL_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema }));
  const http: HttpServer = createServer(async (req, res) => {
    const mcp = new Server({ name: 'block-mcp-eval', version: '1.0.0' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
    mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
      try {
        const result = dispatch(store, request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: true, message: (err as Error).message }) }], isError: true };
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void mcp.close();
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500).end(String((err as Error).message));
    }
  });
  await new Promise<void>((ok) => http.listen(0, '127.0.0.1', ok));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise<void>((ok) => http.close(() => ok())),
  };
}

/** Runs one prompt through `claude -p` with only the eval MCP tools, and returns its stream-json events. */
function runClaude(prompt: string, mcpUrl: string): Promise<StreamEvent[]> {
  const mcpConfig = JSON.stringify({ mcpServers: { [MCP_NAME]: { type: 'http', url: mcpUrl } } });
  const args = [
    '-p', '--model', MODEL, '--output-format', 'stream-json', '--verbose',
    '--tools', '', '--strict-mcp-config', '--mcp-config', mcpConfig, '--allowedTools', `mcp__${MCP_NAME}`,
    '--setting-sources', 'project', '--disable-slash-commands', '--no-session-persistence',
    '--max-turns', String(MAX_TURNS), '--system-prompt', SYSTEM_PROMPT,
  ];
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  return new Promise((resolve, reject) => {
    const child = spawn(CLAUDE_BIN, args, { cwd: CLAUDE_CWD, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      const events: StreamEvent[] = [];
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        try { events.push(JSON.parse(line) as StreamEvent); } catch { /* not an event line */ }
      }
      if (!events.some((e) => e.type === 'result')) {
        reject(new Error(`claude exited ${code} with no result event: ${(err || out).slice(0, 500)}`));
        return;
      }
      resolve(events);
    });
    child.stdin.end(prompt);
  });
}

async function runScenario(scenario: Scenario): Promise<RunOutput> {
  const store = new FixtureStore(FIXTURE_PATH);
  const server = await startToolServer(store);
  const start = performance.now();
  let events: StreamEvent[];
  try {
    events = await runClaude(scenario.prompt(store), server.url);
  } finally {
    await server.close();
  }
  const duration = performance.now() - start;

  const init = events.find((e) => e.type === 'system' && e.subtype === 'init');
  if (init?.apiKeySource !== 'none') {
    throw new Error(`claude used an API key (apiKeySource: ${init?.apiKeySource ?? 'not reported'}); it must use the Claude account login.`);
  }
  const mcp = init.mcp_servers?.find((s) => s.name === MCP_NAME);
  if (mcp?.status !== 'connected') {
    throw new Error(`the eval MCP server did not connect (status: ${mcp?.status ?? 'missing'}).`);
  }
  const result = events.find((e) => e.type === 'result') as StreamEvent;
  if (result.is_error && result.subtype === 'success') {
    throw new Error(`claude: ${String(result.result).slice(0, 500)}`);
  }
  const usage = result.usage ?? {};
  const grade = scenario.assert(store);

  return {
    scenario: scenario.name,
    passed: grade.passed,
    reason: grade.reason,
    turns: result.num_turns ?? 0,
    duration_ms: Math.round(duration),
    // The CLI caches the prompt, so count cached and uncached input alike.
    input_tokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
    output_tokens: usage.output_tokens ?? 0,
    usd: result.total_cost_usd ?? 0,
    tool_calls: store.callCounts,
    finish_reason: result.subtype === 'success' ? (result.stop_reason ?? 'unknown') : (result.subtype ?? 'unknown'),
  };
}

function dispatch(store: FixtureStore, name: string, input: Record<string, unknown>): unknown {
  switch (name) {
    case 'get_page_blocks':
      return store.getPageBlocks(input as Parameters<FixtureStore['getPageBlocks']>[0]);
    case 'insert_blocks':
      return store.insertBlocks(input as Parameters<FixtureStore['insertBlocks']>[0]);
    case 'delete_block':
      return store.deleteBlock(input as Parameters<FixtureStore['deleteBlock']>[0]);
    case 'update_block':
      return store.updateBlock(input as Parameters<FixtureStore['updateBlock']>[0]);
    case 'replace_block_range':
      return store.replaceBlocks(input as Parameters<FixtureStore['replaceBlocks']>[0]);
    default:
      throw new Error(`Unknown tool in eval harness: ${name}`);
  }
}

async function main(): Promise<void> {
  const scenarios = SCENARIOS.filter((sc) => !ONLY || ONLY.includes(sc.name));
  if (!scenarios.length) {
    console.error(`No scenario matches EVAL_ONLY=${process.env.EVAL_ONLY}`);
    process.exit(1);
  }
  const results: RunOutput[] = [];

  for (const scenario of scenarios) {
    process.stderr.write(`\nRunning ${scenario.name} ... `);
    const out = await runScenario(scenario);
    results.push(out);
    process.stderr.write(
      `${out.passed ? 'PASS' : 'FAIL'} (${out.turns} turns, ${out.duration_ms}ms, ` +
        `${out.input_tokens}/${out.output_tokens} tok, $${out.usd.toFixed(4)})\n`,
    );
    if (!out.passed) process.stderr.write(`  ↳ ${out.reason}\n`);
  }

  mkdirSync(RESULTS_DIR, { recursive: true });
  const summary = {
    model: MODEL,
    fixture: 'gravitycalendar-creating-a-calendar',
    ran_at: new Date().toISOString(),
    pass_count: results.filter((r) => r.passed).length,
    total: results.length,
    avg_duration_ms: Math.round(results.reduce((s, r) => s + r.duration_ms, 0) / results.length),
    avg_input_tokens: Math.round(results.reduce((s, r) => s + r.input_tokens, 0) / results.length),
    avg_output_tokens: Math.round(results.reduce((s, r) => s + r.output_tokens, 0) / results.length),
    results,
  };
  const outPath = join(RESULTS_DIR, ONLY ? 'partial.json' : 'baseline.json');
  writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n');
  process.stderr.write(`\nResults: ${summary.pass_count}/${summary.total} pass → ${outPath}\n`);
  process.exit(summary.pass_count === summary.total ? 0 : 1);
}

main().catch((err) => {
  console.error('Eval runner failed:', err);
  process.exit(1);
});
