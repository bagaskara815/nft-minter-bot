import test from 'node:test';
import assert from 'node:assert/strict';
import { escMd, escUrl, sendMd } from '../src/format.js';

test('escMd escapes Telegram legacy Markdown special characters', () => {
  assert.equal(escMd('cool_nft*2 [v1] `test`'), 'cool\\_nft\\*2 \\[v1] \\`test\\`');
  assert.equal(escUrl('https://example.com/a(1)'), 'https://example.com/a(1%29');
});

test('sendMd falls back to plain text when Telegram rejects entity parsing', async () => {
  const calls = [];
  const mockBot = {
    async sendMessage(_chatId, text, opts) {
      calls.push({ text, opts });
      if (opts?.parse_mode === 'Markdown') {
        throw new Error("ETELEGRAM: 400 Bad Request: can't parse entities: Can't find end of the entity");
      }
      return { message_id: 99, text };
    },
  };
  const res = await sendMd(mockBot, 123, 'broken _markdown', { disable_web_page_preview: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].opts.parse_mode, 'Markdown');
  assert.equal(calls[1].opts.parse_mode, undefined);
  assert.equal(calls[1].opts.disable_web_page_preview, true);
  assert.equal(res.message_id, 99);
});
