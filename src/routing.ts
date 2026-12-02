// Decide which bots answer a message, following the design doc's routing table:
// no mention or @all -> every bot; @name -> only the named bot(s).
// The mention must not follow an ASCII word character, so "user@claude.com"
// is not a mention, while "请@claude看看" is.
const MENTION = /(?<![A-Za-z0-9_.+-])[@＠]([A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*)/g;

// The one bot allowed to write common memory this round: the bot the message
// singles out, otherwise the configured default writer.
export function designatedWriter(targets: readonly string[], defaultWriter: string): string {
  return targets.length === 1 ? targets[0] : defaultWriter;
}

/** The bots named one by one with @name, in the bots' order. `@all` names none of them. */
export function mentionedBots(content: string, bots: readonly string[]): string[] {
  const mentioned = new Set<string>();
  for (const match of content.matchAll(MENTION)) {
    const name = match[1].toLowerCase();
    const bot = bots.find(candidate => candidate.toLowerCase() === name);
    if (bot) mentioned.add(bot);
  }
  return bots.filter(bot => mentioned.has(bot));
}

export function resolveTargets(content: string, bots: readonly string[]): string[] {
  for (const match of content.matchAll(MENTION)) if (match[1].toLowerCase() === 'all') return [...bots];
  const mentioned = mentionedBots(content, bots);
  // Unknown names are ignored; a message that names no known bot goes to everyone.
  return mentioned.length ? mentioned : [...bots];
}
