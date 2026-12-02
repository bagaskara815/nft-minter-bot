// format.js — Telegram legacy Markdown escaping and safe-send helpers

// Escape Telegram legacy Markdown special characters in dynamic text so an
// unclosed _, *, `, or [ in collection names / error messages never breaks a send.
export function escMd(text) {
  return String(text ?? '').replace(/([_*`\[])/g, '\\$1');
}

// Encode closing parentheses inside Markdown link URLs [label](url).
export function escUrl(url) {
  return String(url ?? '').replace(/\)/g, '%29');
}

// Send a Markdown message and fall back to plain text if Telegram rejects the
// entity formatting, ensuring critical receipts/errors are never dropped.
export async function sendMd(bot, chatId, text, opts = {}) {
  try {
    return await bot.sendMessage(chatId, text, { parse_mode: 'Markdown', ...opts });
  } catch (e) {
    if (/parse entities|can't find end/i.test(e?.message || '')) {
      const { parse_mode: _ignored, ...plainOpts } = opts;
      return await bot.sendMessage(chatId, text, plainOpts).catch(() => null);
    }
    throw e;
  }
}
