/**
 * Slash command compatibility helpers for sa01 parity (augments 0.5.2's
 * built-in `bindAcpSlashCommands` in `core.js`).
 */

function saSlashName(text) {
  return typeof text === "string" ? /^\s*\/([^\s/]+)/u.exec(text)?.[1] : undefined;
}

function saNormalizeCommands(commands) {
  if (!Array.isArray(commands)) throw new Error("ACP commands: invalid command roster");
  const seen = new Set();
  return commands.flatMap((item) => {
    if (!item || typeof item.name !== "string" || !/^[^\s/]+$/u.test(item.name) || seen.has(item.name)) return [];
    seen.add(item.name);
    return [{
      name: item.name,
      description: typeof item.description === "string" ? item.description : "",
      ...(typeof item.input?.hint === "string" ? { hint: item.input.hint } : {})
    }];
  });
}
