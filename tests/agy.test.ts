import test from 'node:test';
import assert from 'node:assert/strict';
import { join, parse, resolve, sep } from 'node:path';
import { parseAgyStatus } from '../src/auth.ts';
import { agyAgentFile, agyConversation, agyDenyRules, agyModel, agyTools, buildArgs, CliError, parseOutput, splitPrompt, subscriptionEnv, usedModel } from '../src/cli.ts';
import { resolveConfig } from '../src/config.ts';
import { parseAgyModels, queryModels } from '../src/models.ts';
import { parseAgyUsage, queryQuota } from '../src/quota.ts';
import type { CliConfig } from '../src/cli.ts';
import type { RunQuery } from '../src/models.ts';

// The Antigravity CLI adapter. Nothing here starts agy; the live check is tests/agy-live.mjs.

const ROOT = resolve('jixia-root', 'project');
const config = (extra: Partial<CliConfig> = {}): CliConfig => ({ provider: 'agy', workDir: 'W', readDir: ROOT, timeoutMs: 1000, ...extra });
const files = { schema: 'S.json', final: 'F.json' };
const good = { reply: '你好', memoryRequests: [], moreToSay: false };
const line = (event: unknown) => JSON.stringify(event);
const init = (model = 'gemini-4-carbon-low') => line({ event: 'init', conversation_id: '0267ee5a-1277-4958-93ab-bcb6b739e53f', init: { model, tools: ['view_file'] } });
const result = (extra: Record<string, unknown>) => line({ event: 'result', result: { conversation_id: '0267ee5a-1277-4958-93ab-bcb6b739e53f', ...extra } });
const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]) as { permissions: { deny: string[] } };

test('every call names the read-only agent, reads only the jixia folder, takes the prompt on stdin and never runs slash commands', () => {
  const args = buildArgs(config({ model: 'gemini-4-carbon', effort: 'low' }), files);
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(after('--agent'), 'jixia');
  assert.equal(after('--add-dir'), ROOT);
  assert.equal(after('--input-format'), 'stream-json');
  assert.equal(after('--output-format'), 'stream-json');
  assert(args.includes('--disable-slash-commands'));
  assert.deepEqual(JSON.parse(after('--json-schema')).required, ['reply', 'memoryRequests', 'moreToSay']);
  // -p takes the next word as its prompt, so it must be the last flag with an empty value.
  assert.equal(args.at(-1), '--print=');
  assert(!args.includes('-p') && !args.includes('--dangerously-skip-permissions'));
  assert.equal(after('--model'), 'gemini-4-carbon-low');
  const deny = settingsOf(args).permissions.deny;
  for (const rule of ['write_file(*)', 'command(*)', 'mcp(*)', 'unsandboxed(*)', 'read_url(*)']) assert(deny.includes(rule), rule);
});

test('the agent file lists only the read tool, search when on, and finish, and inherits none of the user\'s setup', () => {
  const plain = agyAgentFile('稳定部分\n第二行', false);
  assert.match(plain, /^---\nname: jixia\n/);
  assert.match(plain, /\ntools:\n  - read_file\n  - finish\ninheritCustomizations: false\ninheritMcp: false\n---\n稳定部分\n第二行\n$/);
  assert(!/write|command|browser|image/.test(plain.split('---')[1]));
  // finish carries the schema answer back; without it the model only writes text.
  assert.deepEqual(agyTools(true), ['read_file', 'search_web', 'finish']);
  assert.deepEqual(agyTools(false), ['read_file', 'finish']);
  assert.match(agyAgentFile(undefined, true), /  - search_web\n/);
  // With search on, reading pages is no longer denied; everything that writes or runs still is.
  const deny = settingsOf(buildArgs(config({ webSearch: true }), files)).permissions.deny;
  assert(!deny.includes('read_url(*)') && deny.includes('write_file(*)') && deny.includes('command(*)'));
});

test('reads outside the jixia folder are denied by prefix: other drives and every sibling on the way down', () => {
  const { root: drive } = parse(ROOT);
  const parts = ROOT.slice(drive.length).split(sep).filter(Boolean);
  // A made-up file system: each level holds the next folder down, one other folder and one file.
  const list = (dir: string) => {
    const depth = dir.slice(drive.length).split(sep).filter(Boolean).length;
    return depth < parts.length ? [parts[depth].toUpperCase(), `other${depth}`, `file${depth}.txt`] : [];
  };
  const rules = agyDenyRules(ROOT, false, list).filter(rule => rule.startsWith('read_file('));
  const slash = (path: string) => path.split(sep).join('/');
  let dir = drive;
  for (const [depth, part] of parts.entries()) {
    assert(rules.includes(`read_file(${slash(join(dir, `other${depth}`))})`), `sibling at depth ${depth}`);
    assert(rules.includes(`read_file(${slash(join(dir, `file${depth}.txt`))})`), `file at depth ${depth}`);
    // The way down is never denied, whatever its case on disk.
    assert(!rules.some(rule => rule.toLowerCase() === `read_file(${slash(join(dir, part)).toLowerCase()})`));
    dir = join(dir, part);
  }
  if (process.platform === 'win32') {
    assert(rules.includes('read_file(Z:/)'));
    assert(!rules.some(rule => rule.toUpperCase() === `READ_FILE(${drive.slice(0, 2).toUpperCase()}/)`));
  }
});

test('a model with a level is passed as its full ID; a level alone goes to --effort', () => {
  assert.deepEqual(agyModel('gemini-4-neon', 'high'), ['--model', 'gemini-4-neon-high']);
  assert.deepEqual(agyModel('gemini-pro-orchestrator', undefined), ['--model', 'gemini-pro-orchestrator']);
  assert.deepEqual(agyModel(undefined, 'low'), ['--effort', 'low']);
  assert.deepEqual(agyModel(undefined, undefined), []);
});

test('the stable part becomes the agent body; the rest goes on stdin', () => {
  assert.deepEqual(splitPrompt('agy', '稳定\n变化', '稳定'), { system: '稳定', stdin: '变化' });
  assert.deepEqual(splitPrompt('codex', '稳定\n变化', '稳定'), { stdin: '稳定\n变化' });
});

test('the answer comes from the result event; a failed run says why; the model and conversation come from the events', () => {
  const ok = [init(), line({ event: 'step_update', step_update: { step_type: 'agent_response' } }), result({ status: 'SUCCESS', structured_output: good })].join('\n');
  assert.deepEqual(parseOutput('agy', ok, undefined), good);
  assert.equal(usedModel('agy', ok, 'gemini-4-carbon', undefined), 'gemini-4-carbon-low');
  assert.equal(usedModel('agy', 'not json', 'gemini-4-carbon', undefined), 'gemini-4-carbon');
  assert.equal(usedModel('agy', '', undefined, undefined), '默认模型');
  assert.equal(agyConversation(ok), '0267ee5a-1277-4958-93ab-bcb6b739e53f');
  assert.equal(agyConversation('nothing'), undefined);
  const failed = [init(), result({ status: 'ERROR', error: 'model not found' })].join('\n');
  assert.throws(() => parseOutput('agy', failed, undefined), (error: unknown) => error instanceof CliError && error.kind === 'invalid-output' && /ERROR/.test(error.message) && error.detail === 'model not found');
  assert.throws(() => parseOutput('agy', init(), undefined), (error: unknown) => error instanceof CliError && /没有给出回答/.test(error.message));
  assert.throws(() => parseOutput('agy', result({ status: 'SUCCESS', structured_output: { reply: 'x' } }), undefined), CliError);
});

test('Google API-key variables are kept out of the CLI\'s environment', () => {
  assert.deepEqual(subscriptionEnv({ PATH: 'p', GEMINI_API_KEY: 'a', GOOGLE_API_KEY: 'b', GOOGLE_GENAI_USE_VERTEXAI: 'true', GOOGLE_CLOUD_PROJECT: 'kept' }), { PATH: 'p', GOOGLE_CLOUD_PROJECT: 'kept' });
});

const USAGE = line({ conversation_id: '', status: 'SUCCESS', response: '…', command: { name: 'usage', data: { groups: [
  { name: 'Gemini Models', buckets: [
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.98, reset_time: '2026-12-09T03:11:43Z' },
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.66, reset_time: '2026-12-02T08:11:43Z' },
  ] },
  { name: 'Claude and GPT models', buckets: [
    { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.7, reset_time: '2026-12-08T00:00:00Z' },
    { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
  ] },
] } } });

test('the login check: a usage answer means a Google login; an API provider or no login is refused', () => {
  assert.equal(parseAgyStatus(USAGE, undefined).kind, 'subscription');
  assert.match(parseAgyStatus(USAGE, '{"trustedWorkspaces":[]}').detail, /查不到是付费档还是免费档/);
  assert.equal(parseAgyStatus(USAGE, '{"modelProvider":"gemini"}').kind, 'api-key');
  assert.equal(parseAgyStatus('Error: authentication required', undefined).kind, 'not-logged-in');
  assert.equal(parseAgyStatus('garbage', undefined).kind, 'unknown');
  assert.equal(parseAgyStatus(line({ status: 'ERROR', command: { name: 'usage' } }), undefined).kind, 'unknown');
});

test('usage: each model group keeps its two windows; the guard reads the most used of each', async () => {
  const quota = parseAgyUsage(`Fetching…\n${USAGE}`);
  assert.deepEqual(quota.groups?.map(group => [group.name, group.fiveHour?.usedPercent, group.weekly?.usedPercent]), [['Gemini Models', 34, 2], ['Claude and GPT models', 0, 30]]);
  assert.deepEqual([quota.fiveHour?.usedPercent, quota.weekly?.usedPercent], [34, 30]);
  // An untouched bucket's 1970 reset time means no reset is due.
  assert.equal(quota.groups?.[1].fiveHour?.resetsAt, undefined);
  assert.equal(quota.groups?.[0].fiveHour?.resetsAt, '2026-12-02T08:11:43.000Z');
  assert.throws(() => parseAgyUsage('{}'), /没有返回额度数据/);
  const asked: string[][] = [];
  const run: RunQuery = async (executable, args) => { asked.push([executable, ...args]); return { stdout: USAGE, exitCode: 0, timedOut: false }; };
  assert.equal((await queryQuota('agy', { run, openCodex: async () => { throw new Error('unused'); } })).fiveHour?.usedPercent, 34);
  assert.deepEqual(asked, [['agy', '--output-format', 'json', '-p=/usage']]);
});

const MODELS = [
  'gemini-4-neon-high\tGemini 4 Neon (High)', 'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)', 'gemini-4-neon-medium\tGemini 4 Neon (Medium)', 'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)', 'gemini-4-carbon-low\tGemini 4 Carbon (Low)', 'gemini-4-carbon-high\tGemini 4 Carbon (High)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)', 'claude-opus-5-5-high\tClaude Opus 5.5 (High)', 'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'bad id with spaces\tNope', '',
].join('\n');

test('the model list merges level suffixes into one model with its levels; models without levels stand alone', async () => {
  const catalog = parseAgyModels(MODELS);
  assert.deepEqual(catalog.models.map(model => [model.id, model.name, model.efforts.join(',')]), [
    ['gemini-4-neon', 'Gemini 4 Neon', 'low,medium,high,xhigh'],
    ['gemini-4-carbon', 'Gemini 4 Carbon', 'low,medium,high'],
    ['gemini-pro-orchestrator', 'Orchestrator (Carbon)', ''],
    ['claude-opus-5-5', 'Claude Opus 5.5', 'low,medium,high'],
  ]);
  // No default model is reported; with none chosen, only levels every levelled model accepts are offered.
  assert.equal(catalog.defaultModel, undefined);
  assert.deepEqual(catalog.defaultEfforts, ['low', 'medium', 'high']);
  assert.throws(() => parseAgyModels('Fetching available models...\n'), /没有列出/);
  const run: RunQuery = async (executable, args) => { assert.deepEqual([executable, ...args], ['agy', 'models']); return { stdout: MODELS, exitCode: 0, timedOut: false }; };
  assert.equal((await queryModels('agy', { run, openCodex: async () => { throw new Error('unused'); } })).models.length, 4);
});

test('config: agy is a provider, Gemini is a default bot, and compaction may use any CLI', () => {
  assert.deepEqual(resolveConfig(undefined).bots.gemini, { provider: 'agy' });
  assert.equal(resolveConfig({ bots: { g: { provider: 'agy' } }, defaultWriter: 'g' }).bots.g.provider, 'agy');
  assert.throws(() => resolveConfig({ bots: { g: { provider: 'gemini-cli' } }, defaultWriter: 'g' }), /provider 只能是 claude、codex、agy/);
  // Claude's default compaction model must not follow a switch to another CLI.
  assert.deepEqual(resolveConfig({ compact: { provider: 'agy' } }).compact, { provider: 'agy', thresholdTokens: 40_000, keepRounds: 3, maxSummaryTokens: 4_000 });
});
