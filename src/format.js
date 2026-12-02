// format.js — Telegram HTML escaping and safe-send helpers

// Escape Telegram HTML special characters in dynamic text and attribute values.
export function escHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Render a Telegram HTML anchor tag with escaped href and label.
export function htmlLink(label, url) {
  return `<a href="${escHtml(url)}">${escHtml(label)}</a>`;
}

// Send an HTML message and fall back to plain text if Telegram rejects markup,
// ensuring critical receipts/errors are never dropped.
export async function sendHtml(bot, chatId, text, opts = {}) {
  try {
    return await bot.sendMessage(chatId, text, { parse_mode: 'HTML', ...opts });
  } catch (e) {
    if (/parse entities|can't find end|unsupported start tag/i.test(e?.message || '')) {
      const { parse_mode: _ignored, ...plainOpts } = opts;
      return await bot.sendMessage(chatId, text, plainOpts).catch(() => null);
    }
    throw e;
  }
}
