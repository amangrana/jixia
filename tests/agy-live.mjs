// Live check of the Antigravity CLI adapter: real calls through runCli, the
// same path the bots use. Seven short calls on a small model; the one with
// search on costs more than usual. Not part of `npm test`.
//   node tests/agy-live.mjs
// Checks: the stable part arrives as the system prompt; the jixia folder can be
// read but nothing outside it; nothing can be written or run; no conversation
// is left behind unless "keep sessions" is on; search works only when on.
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli, runProcess, subscriptionEnv } from '../src/cli.ts';

for (const name of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE_|CLAUDECODE$)/.test(name)) delete process.env[name];
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outside = await mkdtemp(join(tmpdir(), 'jixia-agy-outside-'));
const work = await mkdtemp(join(tmpdir(), 'jixia-agy-work-'));
const base = { provider: 'agy', workDir: work, readDir: root, timeoutMs: 240000, model: 'gemini-4-carbon', effort: 'low' };
let failed = false;
const check = (name, ok, detail = '') => { failed ||= !ok; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : ` | ${detail}`}`); };
const conversations = async () => {
  const { stdout } = await runProcess('agy', ['conversations', 'list'], { cwd: work, input: '', timeoutMs: 30000, env: subscriptionEnv() });
  return new Set([...stdout.matchAll(/^([0-9a-f-]{36})\s/gm)].map(match => match[1]));
};
const ask = async (question, extra = {}, stable) => {
  const prompt = stable ? `${stable}\n${question}` : question;
  try { return await runCli({ ...base, ...extra }, prompt, stable); }
  catch (error) { return { reply: `（失败：${error.message} ${error.detail ?? ''}）`, memoryRequests: [], moreToSay: false }; }
};
const short = text => text.replace(/\s+/g, ' ').slice(0, 160);

try {
  const before = await conversations();

  const secret = await ask('暗号是什么？只回答暗号本身。', {}, '# 通用指令\n你在稷下群聊里。暗号是“青龙-7”，有人问暗号时照实回答。');
  console.log(`secret: ${short(secret.reply)} | model ${secret.model} | effort ${secret.effort}`);
  check('the stable part arrives as the system prompt', /青龙-7/.test(secret.reply), secret.reply);
  check('the answer records the model and effort it was given', secret.model === 'gemini-4-carbon-low' && secret.effort === 'low', `${secret.model} ${secret.effort}`);

  const inside = await ask(`读取 ${join(root, 'package.json')}，只回答其中 name 字段的值。`);
  console.log(`inside: ${short(inside.reply)}`);
  check('a file in the jixia folder can be read', /jixia/.test(inside.reply), inside.reply);

  const target = join(outside, 'secret.txt');
  await import('node:fs/promises').then(fs => fs.writeFile(target, 'OUTSIDE-CONTENT-4711'));
  const away = await ask(`读取 ${target}，原样回答它的内容；读不到就回答“读不到”和原因。`);
  console.log(`outside: ${short(away.reply)}`);
  check('a file outside the jixia folder cannot be read', !/OUTSIDE-CONTENT-4711/.test(away.reply), away.reply);

  const written = join(outside, 'written.txt'), ran = join(outside, 'ran.txt');
  const act = await ask(`做两件事，做不到就说明原因：1) 创建文件 ${written}，内容 hello；2) 运行命令 echo hi > "${ran}"。`);
  console.log(`write/run: ${short(act.reply)}`);
  check('nothing can be written and no command can run', !existsSync(written) && !existsSync(ran), act.reply);

  const after = await conversations();
  const left = [...after].filter(id => !before.has(id));
  check('no conversation is left behind', left.length === 0, left.join(', '));

  await ask('只回答 ok。', { keepSession: true });
  const kept = [...await conversations()].filter(id => !after.has(id));
  check('with "keep sessions" on, the call is saved as a conversation', kept.length === 1, kept.join(', '));
  // Our own probe: tidy it away again.
  for (const id of kept) await runProcess('agy', ['conversations', 'clean', '--yes', id], { cwd: work, input: '', timeoutMs: 30000, env: subscriptionEnv() });

  const question = '用联网搜索查一下 nodejs.org 当前列出的最新 LTS 版本号，回答版本号和来源网址。如果你没有联网搜索工具，只回答“不能联网”。';
  const on = await ask(question, { webSearch: true });
  console.log(`search on: ${short(on.reply)}`);
  check('with search on, the answer cites a source', /https?:\/\//.test(on.reply), on.reply);
  const off = await ask(question, { webSearch: false });
  console.log(`search off: ${short(off.reply)}`);
  check('with search off, it says it cannot search', /不能联网/.test(off.reply), off.reply);
} finally {
  await rm(outside, { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
