import { readFile } from 'node:fs/promises';
import { designatedWriter } from './routing.ts';
import { estimateTokens } from './tokens.ts';
import type { ChatMessage, DiscussionStep, Prepare } from './scheduler.ts';

// Builds the full prompt for one bot. Every call is a fresh headless session,
// so everything the bot should know has to be in here.

export const DEFAULT_MAX_PROMPT_TOKENS = 120_000;
export { estimateTokens };

export type Summary = { coveredThroughSeq: number; body: string };

// The summary file starts with a front-matter block recording how far it covers.
// A file without it is refused: guessing the boundary would silently drop or
// duplicate part of the conversation.
export function parseSummary(text: string): Summary {
  if (!text.trim()) return { coveredThroughSeq: 0, body: '' };
  const match = /^---\r?\ncoveredThroughSeq:\s*(\d+)\r?\n---\r?\n?/.exec(text);
  if (!match) throw new Error('摘要文件缺少 coveredThroughSeq 文件头');
  return { coveredThroughSeq: Number(match[1]), body: text.slice(match[0].length).trim() };
}

// A summary that does not line up with the history would silently drop or
// duplicate part of the conversation, so it is refused like a missing header.
export function checkSummary(summary: Summary, history: readonly ChatMessage[]): void {
  const covered = summary.coveredThroughSeq;
  if (covered === 0) return;
  if (!summary.body) throw new Error(`摘要文件声明覆盖到 seq ${covered}，但正文是空的`);
  const last = history.at(-1)?.seq ?? 0;
  if (covered > last) throw new Error(`摘要文件声明覆盖到 seq ${covered}，但聊天记录只到 seq ${last}`);
  // Rounds are compressed whole: the first message after the boundary must open a round.
  const next = history.find(message => message.seq > covered);
  if (next && next.type !== 'user') throw new Error(`摘要文件的 coveredThroughSeq（${covered}）不在一轮的末尾`);
}

// One JSON object per line. JSON keeps a message that quotes another message
// from being mistaken for a real one.
export function renderMessage(message: ChatMessage): string {
  // An answer given in a discussion says which step it belongs to, so bots can tell the steps apart.
  const step = message.discussion === undefined ? {} : { discussion: message.discussion };
  if (message.type === 'failure') return JSON.stringify({ seq: message.seq, from: message.from, ...step, failed: true });
  // Notices come from the app ("system"), so bots know which memory writes went through.
  return JSON.stringify({ seq: message.seq, from: message.from, ...step, content: message.content });
}

export type PromptParts = {
  /** Content of prompts/system.md, with {{self}}, {{members}} and {{records}} placeholders. */
  system: string;
  bot: string;
  bots: readonly string[];
  recordsPath: string;
  common: string;
  self: string;
  summary: Summary;
  /** Full chat history up to, but not including, the current message. */
  history: readonly ChatMessage[];
  message: ChatMessage;
  /** Bot allowed to write common memory this round; empty when nobody may (discussion steps). */
  writer: string;
  /** The discussion instructions for this step, when the round is in a discussion past its first answers. */
  discussion?: string;
};

const section = (title: string, body: string) => `# ${title}\n${body.trim() || '（空）'}\n`;

// Fixed order; it is also the priority order from lowest to highest, as the
// design doc notes. The first four sections stay the same from round to round
// until a memory write or a compaction; the last two change every round.
// They are returned apart because a prompt cache only reuses whole blocks:
// see `stable` in runCli.
export function assembleParts(parts: PromptParts): { stable: string; changing: string } {
  const system = parts.system
    .replaceAll('{{self}}', parts.bot)
    .replaceAll('{{members}}', parts.bots.join('、'))
    .replaceAll('{{records}}', parts.recordsPath);
  const recent = parts.history.filter(message => message.seq > parts.summary.coveredThroughSeq);
  return {
    stable: [
      section('通用指令', system),
      section('公共记忆', parts.common),
      section('你的各自记忆', parts.self),
      section('对话摘要', parts.summary.body),
    ].join('\n'),
    changing: [
      section('摘要之后的原文', recent.map(renderMessage).join('\n')),
      section('当前用户消息', `本轮可以写公共记忆的 bot：${parts.writer || '无（讨论回合不写记忆）'}\n${renderMessage(parts.message)}`),
      ...(parts.discussion ? [section('自动讨论', parts.discussion)] : []),
    ].join('\n'),
  };
}

/** The whole prompt as one text: the stable part, a newline, the changing part. */
export function assemblePrompt(parts: PromptParts): string {
  const { stable, changing } = assembleParts(parts);
  return `${stable}\n${changing}`;
}

const readOptional = async (path: string) => {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
};

export type ContextSources = {
  systemPath: string;
  commonPath: string;
  selfPath: (bot: string) => string;
  summaryPath: string;
  recordsPath: string;
  bots: readonly string[];
  /** A function when it can change: a bot switched off hands the job to the next one. */
  defaultWriter: string | (() => string);
  maxPromptTokens?: number;
  /** prompts/discussion.md: a "# 讨论回合" part and a "# 小结" part. Needed only for discussions. */
  discussionPath?: string;
};

/** The instructions for one discussion step, from the template's two parts. */
export function discussionInstructions(template: string, step: DiscussionStep): string {
  const [rounds, summary] = template.split(/^# 小结[ \t]*$/m);
  if (summary === undefined) throw new Error('讨论指令文件里缺少“# 小结”一节');
  const text = step.round === 'summary' ? summary : rounds.replace(/^# 讨论回合[ \t]*$/m, '');
  return text.replaceAll('{{round}}', String(step.round)).replaceAll('{{rounds}}', String(step.rounds)).trim();
}

// Reads every file once per round and builds all target bots' prompts before
// any CLI starts, so bots in the same round see the same history and memory.
export function createPreparer(sources: ContextSources): Prepare {
  const limit = sources.maxPromptTokens ?? DEFAULT_MAX_PROMPT_TOKENS;
  return async ({ message, history, step }) => {
    // In a plain round, and in the first step of a discussion, the user's message
    // is the last record. Later steps come after the first answers, which are
    // then part of the record the bots respond to.
    const later = step !== undefined && step.round !== 1;
    const current = later ? history.find(record => record.id === message.id && record.type === 'user') : history.at(-1);
    if (!current || current.id !== message.id) throw new Error('本轮历史的最后一条不是当前消息');
    const earlier = history.filter(record => record !== current);
    const discussion = later ? discussionInstructions(await readFile(sources.discussionPath ?? '', 'utf8').catch(() => { throw new Error('读不到讨论指令文件 prompts/discussion.md'); }), step) : undefined;
    // Shared inputs fail the round for everyone. A bot's own memory is private
    // input, so an unreadable file there fails only that bot.
    const [system, common, summaryText, selves] = await Promise.all([
      readFile(sources.systemPath, 'utf8'),
      readOptional(sources.commonPath),
      readOptional(sources.summaryPath),
      Promise.allSettled(message.targets.map(bot => readOptional(sources.selfPath(bot)))),
    ]);
    const summary = parseSummary(summaryText);
    try { checkSummary(summary, history); }
    catch (error) { throw new Error(`${(error as Error).message}。请修正或删除 ${sources.summaryPath}（删除后改用全部原文）`); }
    // Discussion steps after the first answers never write memory.
    const writer = later ? '' : designatedWriter(message.targets, typeof sources.defaultWriter === 'function' ? sources.defaultWriter() : sources.defaultWriter);
    return Object.fromEntries(message.targets.map((bot, index) => {
      const self = selves[index];
      if (self.status === 'rejected') return [bot, { error: `无法读取 ${bot} 的各自记忆：${self.reason instanceof Error ? self.reason.message : String(self.reason)}` }];
      const parts = { system, bot, bots: sources.bots, recordsPath: sources.recordsPath, common, self: self.value, summary, history: earlier, message: current, writer, ...(discussion ? { discussion } : {}) };
      const { stable, changing } = assembleParts(parts);
      const prompt = `${stable}\n${changing}`;
      const tokens = estimateTokens(prompt);
      if (tokens <= limit) return [bot, { prompt, stable }];
      // Refuse rather than truncate: a silently shortened context gives answers
      // nobody can explain. Say which part is too big, because the remedies differ.
      const withoutHistory = estimateTokens(assemblePrompt({ ...parts, history: [], summary: { coveredThroughSeq: 0, body: '' } }));
      return [bot, { error: withoutHistory > limit
        ? `上下文过长，已拒绝调用：不算聊天历史就有约 ${withoutHistory} token，上限 ${limit}。请缩短这条消息或整理记忆文件`
        : `上下文过长，已拒绝调用：累计聊天历史过长（估算 ${tokens} token，上限 ${limit}），需要压缩后才能继续` }];
    }));
  };
}
