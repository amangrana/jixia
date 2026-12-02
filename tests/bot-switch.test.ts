import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Scheduler } from '../src/scheduler.ts';
import type { Bot, ChatMessage } from '../src/scheduler.ts';

// Bots switched off in the sidebar, as the scheduler sees them. No CLI is started.

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await mkdtemp(join(process.cwd(), '.scheduler-test-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  return directory;
}
const names = ['claude', 'chatgpt', 'gemini'];
const echo = (calls: string[]): Record<string, Bot> => Object.fromEntries(names.map(name => [name, async input => {
  calls.push(`${name}@${input.step?.round ?? 'plain'}`);
  return { reply: `${name}:${input.message.content}`, moreToSay: true };
}]));
const said = (history: ChatMessage[]) => history.filter(m => m.type !== 'user').map(m => m.type === 'notice' ? `notice:${m.content}` : `${m.from}@${m.discussion ?? 'plain'}`);

test('a switched-off bot is left out of messages to everyone, and one named on its own gets a notice instead', async t => {
  const off = new Set(['gemini']);
  const calls: string[] = [];
  const scheduler = await Scheduler.open(await fixture(t), echo(calls), { isOn: bot => !off.has(bot) });
  await scheduler.enqueue({ id: 'm1', content: '大家好' });
  await scheduler.enqueue({ id: 'm2', content: '@all 也问一下' });
  await scheduler.enqueue({ id: 'm3', content: '@gemini 你在吗' });
  await scheduler.enqueue({ id: 'm4', content: '@gemini @claude 两位' });
  await scheduler.runUntilIdle();
  assert.deepEqual(calls.sort(), ['chatgpt@plain', 'chatgpt@plain', 'claude@plain', 'claude@plain', 'claude@plain']);
  const rounds = (id: string) => said(scheduler.history.filter(m => m.replyTo === scheduler.history.find(u => u.id === id)!.seq)).sort();
  assert.deepEqual(rounds('m1'), ['chatgpt@plain', 'claude@plain']);
  assert.deepEqual(rounds('m2'), ['chatgpt@plain', 'claude@plain']);
  assert.deepEqual(rounds('m3'), ['notice:gemini 已关闭，没有发给它']);
  assert.deepEqual(rounds('m4'), ['claude@plain', 'notice:gemini 已关闭，没有发给它']);
});

test('a queued message follows a switch made after it was sent; with every bot off only a notice is said', async t => {
  const off = new Set(['gemini']);
  const calls: string[] = [];
  const directory = await fixture(t);
  const scheduler = await Scheduler.open(directory, echo(calls), { isOn: bot => !off.has(bot) });
  await scheduler.enqueue({ id: 'm1', content: '排队时 gemini 关着' });
  off.delete('gemini');
  await scheduler.runUntilIdle();
  assert.deepEqual(calls.sort(), ['chatgpt@plain', 'claude@plain', 'gemini@plain']);
  for (const name of names) off.add(name);
  await scheduler.enqueue({ id: 'm2', content: '都关了' });
  await scheduler.runUntilIdle();
  assert.deepEqual(said(scheduler.history).slice(-1), ['notice:没有开着的 bot']);
  assert.equal(scheduler.round, null);
  // The journal records who the round was really for, so a reopen agrees.
  const reopened = await Scheduler.open(directory, echo([]), { isOn: () => true });
  assert.deepEqual(said(reopened.history), said(scheduler.history));
});

test('a discussion counts only bots that are on, drops one switched off between steps, and the summary falls to one that is on', async t => {
  const off = new Set(['gemini']);
  const calls: string[] = [];
  const scheduler = await Scheduler.open(await fixture(t), echo(calls), { isOn: bot => !off.has(bot), discussion: { defaultWriter: () => 'claude' } });
  await scheduler.enqueue({ id: 'm1', content: '@claude @gemini 讨论一下', discuss: 2 });
  await scheduler.runUntilIdle();
  assert.deepEqual(said(scheduler.history), ['notice:gemini 已关闭，没有发给它', 'claude@plain', 'notice:开着的 bot 不到两个，不讨论']);

  // Three bots on; claude (the default writer) is switched off after the first answers.
  off.clear();
  const order: string[] = [];
  const switching: Record<string, Bot> = Object.fromEntries(names.map(name => [name, async input => {
    order.push(`${name}@${input.step?.round}`);
    if (input.step?.round === 1 && name === 'claude') off.add('claude');
    return { reply: name, moreToSay: true };
  }]));
  const second = await Scheduler.open(await fixture(t), switching, { isOn: bot => !off.has(bot), discussion: { defaultWriter: () => 'claude' } });
  await second.enqueue({ id: 'm1', content: '讨论', discuss: 1 });
  await second.runUntilIdle();
  assert.deepEqual(order.filter(call => !call.endsWith('@1')).sort(), ['chatgpt@2', 'chatgpt@summary', 'gemini@2']);
});
