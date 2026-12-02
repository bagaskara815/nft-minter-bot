#!/usr/bin/env node
// bot.js — Telegram NFT minter bot. Owner-guarded. Wraps the mint engine.
//
// Commands:
//   /mint <url|contract> [chain] [amount]   — detect + simulate + send + report
//   /mintat <time> | <url|contract> ...      — mint at a scheduled time
//   /mintopen <url|contract> ...             — poll on-chain open, mint the instant it opens
//   /check <url|contract> [chain]            — dry-run: detect fn/price, no send
//   /jobs                                    — list scheduled/running mint jobs
//   /cancel <id>                             — cancel a scheduled job
//   /wallet                                  — show wallet address + balances
//   /help
import 'dotenv/config';
import TelegramBot from 'node-telegram-bot-api';
import { ethers } from 'ethers';
import { parseTarget } from './parse.js';
import { resolveTarget } from './resolve.js';
import { mintOne, mintMany, detectMintFunction, detectPrice } from './mint.js';
import { extractMaxPriceSpec, parsePriceSpec, resolveTargetPrice } from './price.js';
import { detectSeadrop, getPublicDrop, getAllowlistRoot, getMintMechanisms, tokenStatus } from './seadrop.js';
import { checkAllowlist } from './allowlist.js';
import { getEligibleLists, pickBestList } from './scatter.js';
import { getDropStages, getDropEligibility, getCollectionMeta, getEligibleOpenWindow } from './opensea-drop.js';
import { getSessionCookies } from './opensea-auth.js';
import { getProvider, CHAIN_IDS, explorerUrl } from './chains.js';
import { mintAt, mintWhenOpen, parseWhen, resolveOpenTime } from './schedule.js';
import { loadWallets, selectWallets, extractWalletSpec } from './wallets.js';
import { fmtWIB, fmtDuration } from './time.js';
import { escHtml, htmlLink, sendHtml } from './format.js';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!TOKEN) { console.error('[FAIL] TELEGRAM_BOT_TOKEN not set'); process.exit(1); }
if (!process.env.PRIVATE_KEY) { console.error('[FAIL] PRIVATE_KEY not set'); process.exit(1); }

// Owner allowlist: comma-separated Telegram user IDs. Empty = deny all (safe default).
const ALLOWED = (process.env.ALLOWED_USER_IDS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

const WALLETS = loadWallets();
const wallet = WALLETS[0];
if (!wallet) { console.error('[FAIL] no wallets loaded (set PRIVATE_KEY in .env)'); process.exit(1); }
// dropPendingUpdates: ignore the backlog Telegram queued while the bot was
// offline (or from a previous deployment sharing this token), so stale/foreign
// commands aren't processed on start.
// Resilient polling: bounded long-poll + auto-restart on transient network
// errors so an unstable laptop/VPS connection can't leave the bot hung.
const bot = new TelegramBot(TOKEN, {
  polling: {
    params: { timeout: 30 },
    interval: 300,
    autoStart: true,
    dropPendingUpdates: true,
  },
  request: { timeout: 30000 }, // fail a stuck HTTP call instead of hanging forever
});

// Send that never throws — a blocked user / 403 must not crash the process.
async function safeSend(chatId, text, opts) {
  try {
    return await bot.sendMessage(chatId, text, opts);
  } catch (e) {
    console.error(`[send] ${chatId}: ${e.message}`);
    return null;
  }
}

function isAllowed(msg) {
  if (ALLOWED.length === 0) return false;
  return ALLOWED.includes(String(msg.from?.id));
}

function guard(handler) {
  return async (msg, match) => {
    if (!isAllowed(msg)) {
      await safeSend(msg.chat.id, `⛔ Not authorized. Your ID: ${msg.from?.id}`);
      return;
    }
    try {
      await handler(msg, match);
    } catch (e) {
      await safeSend(msg.chat.id, `❌ ${e.message}`);
    }
  };
}

// In-memory registry of scheduled/running mint jobs (lost on restart).
const jobs = new Map();
let jobSeq = 0;

function addJob(meta) {
  const id = String(++jobSeq);
  jobs.set(id, { id, controller: new AbortController(), createdAt: Date.now(), ...meta });
  return jobs.get(id);
}

function fmtJob(j) {
  const when = j.whenUnix ? fmtWIB(j.whenUnix) : (j.mode === 'open' ? '⚡ saat buka' : '—');
  const w = j.wallets > 1 ? ` · ${j.wallets}w` : '';
  const p = j.maxPriceWei != null ? ` · 🛡 max ${ethers.formatEther(j.maxPriceWei)} ETH` : '';
  const dot = j.status === 'running' ? '🟢' : j.status === 'watching' ? '👀' : j.status === 'done' ? '✅' : j.status === 'failed' ? '❌' : '⚪';
  return `${dot} <b>#${escHtml(j.id)}</b> ${escHtml(j.mode)} — <code>${escHtml(j.contract.slice(0, 8))}…</code> × ${j.amount}${w}${p}\n     ${escHtml(j.chain)} · ${escHtml(when)} · <i>${escHtml(j.status)}</i>`;
}

bot.onText(/^\/start$|^\/help$/, guard(async (msg) => {
  await sendHtml(bot, msg.chat.id, [
    '🤖 <b>NFT MINTER BOT</b>',
    '━━━━━━━━━━━━━━━━━━━━',
    '',
    '⚡ <b>Mint</b>',
    '<code>/mint</code> (<code>/m</code>) <code>&lt;url|contract&gt; [chain] [amount] [max:price]</code> — mint sekarang',
    '<code>/mintat</code> (<code>/ma</code>) <code>&lt;time&gt; | &lt;target&gt; … [max:price]</code> — mint terjadwal',
    '<code>/mintopen</code> (<code>/mo</code>) <code>&lt;target&gt; … [max:price]</code> — mint saat buka',
    '',
    '🛡 <b>Proteksi Harga</b> (cegah bait-and-switch / kenaikan harga)',
    '   <code>max:0.01</code> · <code>max:free</code> · <code>max:0.05total</code> · <code>max:any</code> (unlimited)',
    '   <i>Default di /mintopen: auto-lock ke harga awal yang terdeteksi.</i>',
    '',
    '🔍 <b>Info &amp; Job</b>',
    '<code>/check</code> (<code>/c</code>) <code>&lt;target&gt;</code> — cek drop + eligibility (no send)',
    '<code>/jobs</code> · <code>/cancel &lt;id&gt;</code> — kelola job terjadwal',
    '<code>/wallet</code> — daftar wallet + saldo',
    '',
    '⏱ <b>Waktu</b>  ISO <code>2026-08-12T14:00</code>, unix, <code>in 5m</code>, <code>30s</code>, <code>2h</code>, <code>HH:MM</code> (WIB)',
    '👛 <b>Wallets</b>  default primary. <code>wallets:all</code> · <code>wallets:3</code> · <code>wallets:1,2</code>',
    '',
    '🔗 <b>Chains</b>  ethereum · base · polygon · arbitrum · optimism · zora · bsc · avalanche · bera · peaq · robinhood · ink · arc · elysium',
    '🧠 Auto-detect: mint fn · harga · gas · Seadrop v1/v2 · allowlist',
  ].join('\n'));
}));

bot.onText(/^\/wallet$/, guard(async (msg) => {
  const chains = Object.keys(CHAIN_IDS);
  const lines = [`👛 <b>WALLETS — ${WALLETS.length}</b>`, '━━━━━━━━━━━━━━━━━━━━', ''];
  for (let i = 0; i < WALLETS.length; i++) {
    const w = WALLETS[i];
    const bals = await Promise.allSettled(chains.map(async (chain) => {
      const bal = await getProvider(chain).getBalance(w.address);
      return { chain, bal };
    }));
    // Only show chains with a non-zero balance to keep it compact.
    const nonzero = bals
      .filter((r) => r.status === 'fulfilled' && r.value.bal > 0n)
      .map((r) => `${escHtml(r.value.chain)} <b>${ethers.formatEther(r.value.bal)}</b>`);
    const label = i === 0 ? ' 🔑 primary' : '';
    lines.push(`<b>${i + 1}.</b>${label} <code>${w.address}</code>`);
    lines.push(`     💰 ${nonzero.length ? nonzero.join('  ·  ') : '<i>saldo 0 di semua chain</i>'}`, '');
  }
  await sendHtml(bot, msg.chat.id, lines.join('\n'));
}));

// Format token supply compactly (e.g. "10,000 (sold out)", "10,000 (3,500 minted)", "10,000").
function fmtSupply(maxSup, totalSup) {
  let max = null;
  let tot = null;
  try { if (maxSup != null) max = BigInt(maxSup); } catch { /* ignore */ }
  try { if (totalSup != null) tot = BigInt(totalSup); } catch { /* ignore */ }
  if (max == null && tot == null) return null;
  if (max != null && tot != null) {
    return (max > 0n && tot >= max)
      ? `${max.toLocaleString('en-US')} (sold out)`
      : `${max.toLocaleString('en-US')} (${tot.toLocaleString('en-US')} minted)`;
  }
  if (max != null) return `${max.toLocaleString('en-US')}`;
  return `${tot.toLocaleString('en-US')} minted`;
}

// Run the collection-check flow for a raw target string (used by /check and by
// the bare-URL auto-listener). `rawInput` may include a wallet spec.
async function runCheck(msg, rawInput) {
  const { chosen, rest } = pickWallets(rawInput);
  const target = await resolveTarget(parseTarget(rest));
  const provider = getProvider(target.chain);
  const signer = (chosen[0] || wallet).connect(provider);
  const amount = target.amount || 1;

  const lines = [
    '🔍 <b>COLLECTION CHECK</b>',
    '━━━━━━━━━━━━━━━━━━━━',
    `📄 <code>${escHtml(target.contract)}</code>`,
    `🔗 ${escHtml(target.chain)}  ·  🎯 mint × ${amount}`,
    '',
  ];

  // OpenSea Drops (OS2): list drop stages; note the relayer/GraphQL mint path.
  if (target.source === 'opensea' && target.slug) {
    const drop = await getDropStages(target.slug).catch(() => null);
    if (drop && drop.stages.length) {
      const now = Math.floor(Date.now() / 1000);
      const [meta, st] = await Promise.all([
        getCollectionMeta(target.slug).catch(() => null),
        tokenStatus(target.contract, provider).catch(() => null),
      ]);
      const title = meta?.name || target.slug;
      lines.push(`⚙️  <b>OpenSea Drop</b> — ${escHtml(title)}${meta?.verified ? ' ✔️' : ''}`);
      const links = [];
      if (meta?.website) links.push(htmlLink('Website', meta.website));
      if (meta?.twitter) links.push(htmlLink('Twitter', meta.twitter));
      if (meta?.discord) links.push(htmlLink('Discord', meta.discord));
      if (meta?.telegram) links.push(htmlLink('Telegram', meta.telegram));
      links.push(htmlLink('explorer', explorerUrl(target.chain, '').replace(/\/tx\/$/, '/address/') + target.contract));
      lines.push(`🔗 ${links.join('  ·  ')}`);
      if (meta?.owner) {
        const oUrl = explorerUrl(target.chain, '').replace(/\/tx\/$/, '/address/') + meta.owner;
        lines.push(`👤 deployer: ${htmlLink(`${meta.owner.slice(0, 10)}…${meta.owner.slice(-4)}`, oUrl)}`);
      }
      const maxSup = st?.maxSupply ?? meta?.totalSupply ?? null;
      const supText = fmtSupply(maxSup, st?.totalSupply);
      if (supText) lines.push(`📦 supply: ${supText}`);
      lines.push('', '🎬 <b>Stages (WIB)</b>');
      for (const s of drop.stages) {
        const price = s.priceUnit ? `${s.priceUnit} ${escHtml(s.symbol)}` : 'FREE';
        const when = s.startTime ? (s.startTime > now ? fmtWIB(s.startTime) : '<b>🟢 BUKA</b>') : '—';
        // MintModuleQuery does not return stageType (that's auth-gated in
        // DropEligibilityQuery), so infer the icon from stageType when present,
        // else from the label text (Public / GTD / presale / allowlist).
        const lbl = (s.label || '').toLowerCase();
        let tag;
        if (s.stageType === 'PUBLIC_SALE' || /public/.test(lbl)) tag = '🌐';
        else if (s.stageType === 'SIGNED_PRESALE' || /presale|signed/.test(lbl)) tag = '🔏';
        else if (/gtd|allowlist|allow list|holder|wl\b|whitelist/.test(lbl)) tag = '🎫';
        else tag = '•';
        // Two-line card: header (icon · name · access stats), footer (price ·
        // max · window). Keeps long labels/timestamps from wrapping mid-token.
        const access = [];
        if (s.maxPerWallet != null) access.push(`max ${s.maxPerWallet}/wallet`);
        if (s.allowlistMemberCount != null) access.push(`👥 ${s.allowlistMemberCount}`);
        lines.push(
          `${tag} <b>${escHtml(s.label || `stage ${s.stageIndex}`)}</b>`,
          `   ${price}  ·  ${access.join('  ·  ') || 'tanpa batas'}  ·  ${when}`,
        );
      }
      // Per-wallet eligibility via DropEligibilityQuery (authed session with the
      // connected-account hint cookie). This resolves per-stage eligibility even
      // BEFORE a stage opens — no mint-probe needed.
      // stageIndex → real stage label from MintModuleQuery ("GTD c00l", "FCFS
      // c00l", …). DropEligibilityQuery has no label field; both queries key
      // the same drop stages, so join here (same approach as getEligibleOpenWindow).
      const stageLabels = new Map(drop.stages.map((s) => [String(s.stageIndex), s.label]));
      lines.push('', '━━━━━━━━━━━━━━━━━━━━', `👛 <b>Eligibility — ${chosen.length} wallet</b>`);
      for (const w of chosen) {
        try {
          const cookie = await getSessionCookies(w.connect(provider));
          const elig = await getDropEligibility(target.slug, w.address, cookie);
          if (!elig || !elig.authed) {
            lines.push(`⚠️ <code>${w.address.slice(0, 10)}…</code>  eligibility tak terbaca (login OK, resolver null)`);
            continue;
          }
          const ok = elig.stages.filter((s) => s.isEligible);
          // Drop-wide wallet stats (new OpenSea accountStageEligibility data).
          const stats = [];
          if (elig.allowlistedWalletCount != null) stats.push(`👥 ${elig.allowlistedWalletCount} wallet di allowlist`);
          if (elig.walletCount != null) stats.push(`📋 ${elig.walletCount} wallet terlacak`);
          if (stats.length) lines.push(`   ${stats.join('  ·  ')}`);
          if (ok.length) {
            const parts = ok.map((s) => {
              // Prefer the drop's own stage name; fall back to the type bucket.
              const label = stageLabels.get(String(s.stageIndex))
                || (s.stageType === 'PUBLIC_SALE' ? 'public' : s.stageType === 'SIGNED_PRESALE' ? 'presale/GTD' : `stage ${s.stageIndex}`);
              const price = s.priceUnit != null ? (s.priceUnit ? `${s.priceUnit} ${escHtml(s.symbol)}` : 'FREE') : '';
              // Per-stage competition: allowlist members vs other tracked wallets.
              const bits = [];
              if (s.allowlistMemberCount != null) bits.push(`allowlist ${s.allowlistMemberCount}`);
              const others = elig.otherEligibleByStage?.[s.stageIndex];
              if (others != null) bits.push(`+${others} wallet lain eligible`);
              return `${escHtml(label)}${price ? ` (${price})` : ''}${bits.length ? ` — ${bits.join(', ')}` : ''}`;
            });
            lines.push(`✅ <code>${w.address.slice(0, 10)}…</code>  eligible:`, ...parts.map((p) => `  - ${p}`));
          } else {
            lines.push(`⚪ <code>${w.address.slice(0, 10)}…</code>  tidak eligible stage apa pun`);
          }
        } catch (e) {
          lines.push(`❌ <code>${w.address.slice(0, 10)}…</code>  gagal cek: ${escHtml(e.message)}`);
        }
      }
      await sendHtml(bot, msg.chat.id, lines.join('\n'), { disable_web_page_preview: true });
      return;
    }
    // Not an OS2 drop (older Seadrop-direct) → fall through to Seadrop checks.
  }

  // Scatter.art collections: list mint lists + per-wallet eligibility.
  if (target.source === 'scatter') {
    const col = target.scatter;
    const scLinks = [];
    if (col?.website) scLinks.push(htmlLink('Website', col.website));
    if (col?.twitter) scLinks.push(htmlLink('Twitter', col.twitter));
    if (col?.discord) scLinks.push(htmlLink('Discord', col.discord));
    if (col?.opensea) scLinks.push(htmlLink('OpenSea', col.opensea));
    lines.push(`⚙️  <b>Scatter</b> — ${escHtml(col?.name || target.slug)}`);
    if (scLinks.length) lines.push(`🔗 ${scLinks.join('  ·  ')}`);
    if (col?.creator) {
      const cUrl = explorerUrl(target.chain, '').replace(/\/tx\/$/, '/address/') + col.creator;
      lines.push(`👤 deployer: ${htmlLink(`${col.creator.slice(0, 10)}…${col.creator.slice(-4)}`, cUrl)}`);
    }
    const supText = fmtSupply(col?.maxItems, col?.numItems);
    if (supText) lines.push(`📦 supply: ${supText}`);
    lines.push(
      '',
      '━━━━━━━━━━━━━━━━━━━━',
      `👛 <b>Eligibility — ${chosen.length} wallet</b>`,
    );
    for (const w of chosen) {
      const lists = await getEligibleLists(target.slug, w.address);
      const best = pickBestList(lists);
      if (!best) {
        lines.push(`⚪ <code>${w.address.slice(0, 10)}…</code>  →  <i>tidak eligible list apa pun</i>`);
        continue;
      }
      const priceLabel = best.token_price === '0' ? 'FREE' : `${best.token_price} ${escHtml(best.currency_symbol || '')}`.trim();
      const others = lists.length > 1 ? ` (+${lists.length - 1} list lain)` : '';
      lines.push(`✅ <code>${w.address.slice(0, 10)}…</code>  →  <b>${escHtml(best.name)}</b>  ·  ${priceLabel}${others}`);
    }
    await sendHtml(bot, msg.chat.id, lines.join('\n'), { disable_web_page_preview: true });
    return;
  }

  const sd = await detectSeadrop(target.contract, provider);
  if (sd.version) {
    const [drop, root, mech, st] = await Promise.all([
      getPublicDrop(sd.seadrop, target.contract, provider),
      getAllowlistRoot(sd.seadrop, target.contract, provider),
      getMintMechanisms(sd.seadrop, target.contract, provider),
      tokenStatus(target.contract, provider).catch(() => null),
    ]);
    const now = Math.floor(Date.now() / 1000);
    const active = drop.startTime <= now && (drop.endTime === 0 || drop.endTime >= now);
    const countdown = drop.startTime > now
      ? `⏳ buka dalam <b>${fmtDuration(drop.startTime - now)}</b>`
      : (active ? '🟢 <b>SEDANG BUKA</b>' : '🔴 sudah tutup');
    const window = drop.endTime ? fmtDuration(drop.endTime - drop.startTime) : '∞';

    // Gated mechanisms the bot cannot resolve on-chain.
    const hasSigned = mech.signers.length > 0;
    const hasGated = mech.tokenGated.length > 0;
    const gates = [];
    if (root) gates.push('🔐 merkle allowlist');
    if (hasSigned) gates.push('🔏 signed (server signature)');
    if (hasGated) gates.push('🎫 token-gated');
    if (!gates.length) gates.push('🌐 public only');

    lines.push(
      `⚙️  Seadrop <b>${sd.version}</b>  ·  ${active ? '🟢 ACTIVE' : '🔴 inactive'}`,
      countdown,
    );
    const supText = fmtSupply(st?.maxSupply, st?.totalSupply);
    if (supText) lines.push(`📦 supply: ${supText}`);
    lines.push(
      '',
      '💰 <b>Harga</b>',
      `    ${ethers.formatEther(drop.mintPrice)} ETH / unit`,
      `    ${ethers.formatEther(drop.mintPrice * BigInt(amount))} ETH total (× ${amount})`,
      '',
      '🕒 <b>Jadwal (WIB)</b>',
      `    buka   ${fmtWIB(drop.startTime)}`,
      `    tutup  ${drop.endTime ? fmtWIB(drop.endTime) : 'tanpa batas'}`,
      `    window ${window}`,
      '',
      '📋 <b>Aturan</b>',
      `    max/wallet  ${drop.maxPerWallet}`,
      `    mekanisme   ${gates.join(', ')}`,
    );

    // Warn when eligibility is off-chain (signed / token-gated). The bot can
    // only mint public + merkle allowlist; signed/GTD need OpenSea's signature.
    if (hasSigned || hasGated) {
      lines.push('', '⚠️ <b>Eligibility off-chain</b>');
      if (hasSigned) lines.push('    🔏 signed mint — signature diterbitkan server OpenSea per wallet.');
      if (hasGated) lines.push('    🎫 token-gated — butuh token syarat di wallet.');
      lines.push(
        '    Bot <b>tidak bisa</b> baca eligibility ini on-chain (bukan merkle).',
        '    Wallet yang eligible di OpenSea <b>tidak</b> terdeteksi di sini.',
        '    Mint signed/GTD: pakai OpenSea UI, atau tunggu window public.',
      );
    }

    // Per-wallet MERKLE eligibility only (the part the bot can resolve).
    lines.push('', '━━━━━━━━━━━━━━━━━━━━', `👛 <b>Eligibility merkle — ${chosen.length} wallet</b>`);
    if (root) {
      for (const w of chosen) {
        const al = await checkAllowlist(sd.seadrop, target.contract, w.address, provider, root);
        if (al.eligible) {
          const alPrice = ethers.formatEther(al.mintParams[0]);
          lines.push(`✅ <code>${w.address.slice(0, 10)}…</code>  →  allowlist  ·  ${alPrice} ETH  ·  max ${al.mintParams[1]}`);
        } else {
          lines.push(`⚪ <code>${w.address.slice(0, 10)}…</code>  →  ${escHtml(al.reason || 'tidak di merkle allowlist')}`);
        }
      }
    } else if (hasSigned || hasGated) {
      lines.push('<i>tidak ada merkle allowlist — eligibility via signed/token-gated (off-chain)</i>');
    } else {
      lines.push(`🌐 semua ${chosen.length} wallet → <b>mint public</b> (tidak ada gate)`);
    }
  } else {
    const st = await tokenStatus(target.contract, provider);
    lines.push('⚙️  <b>Generic contract</b> (bukan Seadrop)', '');
    try {
      const fn = await detectMintFunction(target.contract, signer, amount);
      const price = await detectPrice(target.contract, provider, amount);
      lines.push(
        '💰 <b>Mint</b>',
        `    fn     <code>${escHtml(fn.sig)}</code>`,
        `    price  ${price != null ? `${ethers.formatEther(price)} ETH` : '<i>tidak terdeteksi</i>'}`,
      );
    } catch (e) {
      lines.push(`⚠️  mint fn tak dikenali: <i>${escHtml(e.message)}</i>`);
    }
    const supText = fmtSupply(st.maxSupply, st.totalSupply);
    if (supText) lines.push('', `📦 supply: ${supText}`);
  }
  await sendHtml(bot, msg.chat.id, lines.join('\n'), { disable_web_page_preview: true });
}

bot.onText(/^\/(?:check|c)\s+(.+)/s, guard(async (msg, match) => {
  await runCheck(msg, match[1]);
}));

// Auto-listener: a bare message that is just a supported mint URL (OpenSea /
// Scatter / Zora collection, or a raw 0x contract) triggers /check automatically.
const BARE_TARGET_RE = /^(?:https?:\/\/(?:www\.)?(?:opensea\.io|scatter\.art|zora\.co)\/\S+(?:\s.*)?|0x[a-fA-F0-9]{40}(?:\s.*)?)$/;
bot.onText(BARE_TARGET_RE, guard(async (msg) => {
  const text = (msg.text || '').trim();
  // Ignore anything that's actually a command (handled elsewhere).
  if (text.startsWith('/')) return;
  await runCheck(msg, text);
}));

// Shared streaming-mint runner: streams progress into one editable message,
// then posts a final receipt. `runner(onEvent)` performs the actual mint.
async function streamMint(chatId, target, runner, walletCount = 1) {
  const status = await sendHtml(
    bot,
    chatId,
    `⏳ <code>${escHtml(target.contract)}</code> on ${escHtml(target.chain)}${walletCount > 1 ? ` — ${walletCount} wallet` : ''}…`,
  ).catch(() => null);
  const log = [];
  const push = async (line) => {
    if (log[log.length - 1] === line) return;
    log.push(line);
    if (log.length > 14) log.shift();
    if (!status) return;
    await bot.editMessageText(log.join('\n'), {
      chat_id: chatId, message_id: status.message_id, parse_mode: 'HTML',
    }).catch(() => {});
  };

  const tag = (ev) => (ev.wallet ? ` <code>${escHtml(ev.wallet.slice(0, 8))}</code>` : '');
  const onEvent = async (ev) => {
    switch (ev.stage) {
      case 'scheduled': await push(`🕒 dijadwalkan ${escHtml(ev.wib)} — mulai ${fmtDuration(ev.waitMs / 1000)} lagi`); break;
      case 'waiting_open': await push(`⏱ nunggu buka on-chain: ${escHtml(ev.wib)}`); break;
      case 'polling': await push(`🔁 polling tiap ${ev.pollMs}ms sampai buka…`); break;
      case 'still_closed': await push(`🔒 percobaan #${ev.attempts} — ${escHtml(ev.lastErr)}`); break;
      case 'target': await push(`🎯${tag(ev)} target <code>${escHtml(ev.contract)}</code> × ${ev.amount}`); break;
      case 'allowlist': await push(ev.eligible ? `🔐${tag(ev)} allowlist — eligible ✅` : `🌐${tag(ev)} public — <i>${escHtml(ev.reason || 'tak di allowlist')}</i>`); break;
      case 'price_protect': await push(`🛡 proteksi harga: max ${escHtml(ev.maxPriceEth)} ETH${ev.auto ? ' (auto-lock)' : ''}`); break;
      case 'detected': await push(`🧩${tag(ev)} ${escHtml(ev.fn)} — 💰 ${escHtml(ev.price)} ETH`); break;
      case 'gas': await push(`⛽${tag(ev)} gas limit ${escHtml(ev.gasLimit)}`); break;
      case 'sent': await push(`📤${tag(ev)} terkirim <code>${escHtml(ev.hash.slice(0, 14))}…</code>`); break;
      case 'wallet_error': await push(`❌ <code>${escHtml(ev.wallet.slice(0, 8))}</code> ${escHtml(ev.error)}`); break;
    }
  };

  const results = await runner(onEvent);
  const arr = Array.isArray(results) ? results : [results];
  const ok = arr.filter((r) => r.status === 'success').length;
  const multi = arr.length > 1;

  const header = multi
    ? (ok === arr.length ? `🎉 <b>${ok}/${arr.length} MINTED</b>` : ok ? `📊 <b>${ok}/${arr.length} MINTED</b> (${arr.length - ok} gagal)` : `⚠️ <b>0/${arr.length} — SEMUA GAGAL</b>`)
    : (arr[0].status === 'success' ? '🎉 <b>MINTED!</b>' : arr[0].status === 'error' ? '❌ <b>GAGAL</b>' : '⚠️ <b>REVERTED</b>');
  const lines = [header, '━━━━━━━━━━━━━━━━━━━━', `📄 <code>${escHtml(target.contract)}</code>`, `🔗 ${escHtml(target.chain)}`, ''];
  for (const r of arr) {
    if (r.status === 'error') { lines.push(`❌ <code>${escHtml(r.wallet.slice(0, 10))}…</code>  ${escHtml(r.error)}`); continue; }
    const mark = r.status === 'success' ? '✅' : '⚠️';
    const who = multi && r.wallet ? `<code>${escHtml(r.wallet.slice(0, 8))}…</code>  ` : '';
    lines.push(`${mark} ${who}${htmlLink(`${r.hash.slice(0, 12)}…`, r.explorer)} · blok ${r.block}`);
  }
  await sendHtml(bot, chatId, lines.join('\n'), { disable_web_page_preview: true });
  return { ok, total: arr.length, results: arr };
}

// Pull optional wallet spec and max-price spec from the command args.
function pickWalletsAndPrice(input) {
  const { spec: walletSpec, rest: r1 } = extractWalletSpec(input);
  const { spec: priceSpec, rest } = extractMaxPriceSpec(r1);
  const chosen = selectWallets(WALLETS, walletSpec);
  return { chosen, priceSpec, rest };
}

function pickWallets(input) {
  return pickWalletsAndPrice(input);
}

bot.onText(/^\/(?:mint|m)\s+([\s\S]+)/, guard(async (msg, match) => {
  const { chosen, priceSpec, rest } = pickWalletsAndPrice(match[1]);
  const target = await resolveTarget(parseTarget(rest));
  const parsedPrice = priceSpec ? parsePriceSpec(priceSpec, target.amount) : null;
  const maxPriceWei = parsedPrice?.isUnlimited ? null : parsedPrice?.maxPriceWei;
  await streamMint(msg.chat.id, target, (onEvent) => mintMany(target, chosen, onEvent, { maxPriceWei }), chosen.length);
}));

// /mintat <time> | <url|contract> [chain] [amount] [wallets:all|N|1,2] [max:price]
// The "|" separates the time spec from the target (times may contain spaces).
bot.onText(/^\/(?:mintat|ma)\s+([\s\S]+)/, guard(async (msg, match) => {
  const raw = match[1];
  const bar = raw.indexOf('|');
  if (bar === -1) throw new Error('usage: /mintat <time> | <url|contract> [chain] [amount] [wallets:all|N] [max:price]');
  const whenSpec = raw.slice(0, bar).trim();
  const { chosen, priceSpec, rest: targetSpec } = pickWalletsAndPrice(raw.slice(bar + 1).trim());
  const whenUnix = parseWhen(whenSpec);
  if (whenUnix * 1000 <= Date.now()) throw new Error('waktu itu sudah lewat');

  const target = await resolveTarget(parseTarget(targetSpec));
  const parsedPrice = priceSpec ? parsePriceSpec(priceSpec, target.amount) : null;
  let maxPriceWei = parsedPrice?.maxPriceWei;
  const isUnlimited = parsedPrice?.isUnlimited;
  let isAutoProtect = false;

  if (maxPriceWei === undefined && !isUnlimited) {
    try {
      const pInfo = await resolveTargetPrice(target, chosen[0]);
      if (pInfo && pInfo.priceWei != null) {
        maxPriceWei = pInfo.priceWei;
        isAutoProtect = true;
      }
    } catch { /* ignore */ }
  }

  const job = addJob({
    mode: 'at',
    whenUnix,
    contract: target.contract,
    chain: target.chain,
    amount: target.amount || 1,
    wallets: chosen.length,
    maxPriceWei: maxPriceWei ?? null,
    status: 'scheduled',
    chatId: msg.chat.id,
  });

  let protectText = '';
  if (isUnlimited) {
    protectText = '🛡 Proteksi harga: <b>nonaktif (unlimited)</b>';
  } else if (maxPriceWei != null) {
    const label = maxPriceWei === 0n ? 'FREE (0 ETH)' : `${ethers.formatEther(maxPriceWei)} ETH`;
    protectText = `🛡 Proteksi harga: max <b>${label}</b>${isAutoProtect ? ' <i>(auto-lock harga awal)</i>' : ''}`;
  }

  await sendHtml(bot, msg.chat.id, [
    `🗓 <b>Job #${job.id} dijadwalkan</b>`,
    '━━━━━━━━━━━━━━━━━━━━',
    `📄 <code>${escHtml(target.contract)}</code>`,
    `🔗 ${escHtml(target.chain)}  ·  🎯 × ${job.amount}  ·  👛 ${chosen.length} wallet`,
    ...(protectText ? [protectText] : []),
    `⏰ ${fmtWIB(whenUnix)}`,
  ].join('\n'));

  // Fire-and-forget; streams into its own message when it triggers.
  streamMint(msg.chat.id, target, (onEvent) => {
    job.status = 'running';
    return mintAt(target, chosen, whenUnix, onEvent, {
      signal: job.controller.signal,
      maxPriceWei: isUnlimited ? null : maxPriceWei,
    });
  }, chosen.length).then((r) => { job.status = r.ok === r.total ? 'done' : (r.ok ? 'partial' : 'reverted'); })
    .catch((e) => {
      if (job.controller.signal.aborted) return;
      job.status = 'failed';
      safeSend(msg.chat.id, `❌ job #${job.id}: ${e.message}`);
    })
    .finally(() => { setTimeout(() => jobs.delete(job.id), 60_000); });
}));

// /mintopen <url|contract> [chain] [amount] [wallets:all|N] [max:price] — mint on open.
bot.onText(/^\/(?:mintopen|mo)\s+([\s\S]+)/, guard(async (msg, match) => {
  const { chosen, priceSpec, rest } = pickWalletsAndPrice(match[1]);
  const target = await resolveTarget(parseTarget(rest));

  const parsedPrice = priceSpec ? parsePriceSpec(priceSpec, target.amount) : null;
  let maxPriceWei = parsedPrice ? parsedPrice.maxPriceWei : undefined;
  const isUnlimited = parsedPrice?.isUnlimited;
  let isAutoProtect = false;

  // Resolve the stage this wallet is actually eligible for. For OpenSea drops
  // this is the earliest eligible stage (GTD/presale before public); falls
  // back to the on-chain Seadrop window. Shown on the card so the user sees
  // which stage + price + time will be targeted, not "unknown".
  let openAt = null;
  let stageLabel = null;
  if (target.source === 'opensea' && target.slug) {
    try {
      const cookie = await getSessionCookies(chosen[0]);
      const win = await getEligibleOpenWindow(target.slug, chosen[0].address, cookie);
      if (win) {
        openAt = win.startTime;
        const kind = win.stageType === 'PUBLIC_SALE' ? 'public'
          : win.stageType === 'SIGNED_PRESALE' ? 'presale/GTD'
          : win.stageType === 'MERKLE_PRESALE' ? 'allowlist' : `stage ${win.stageIndex}`;
        const price = win.priceUnit ? `${win.priceUnit} ${win.symbol}` : 'FREE';
        stageLabel = `${kind} #${win.stageIndex} · ${price}`;
      }
    } catch { /* eligibility resolve failed → try on-chain below */ }
  }
  if (openAt == null) {
    try { openAt = await resolveOpenTime(target); } catch { /* not seadrop */ }
  }

  // If maxPrice wasn't explicitly provided and not unlimited, auto-lock initial expected price
  if (maxPriceWei === undefined && !isUnlimited) {
    try {
      const pInfo = await resolveTargetPrice(target, chosen[0]);
      if (pInfo && pInfo.priceWei != null) {
        maxPriceWei = pInfo.priceWei;
        isAutoProtect = true;
      }
    } catch { /* ignore */ }
  }

  const job = addJob({
    mode: 'open',
    whenUnix: openAt,
    contract: target.contract,
    chain: target.chain,
    amount: target.amount || 1,
    wallets: chosen.length,
    maxPriceWei: maxPriceWei ?? null,
    status: 'watching',
    chatId: msg.chat.id,
  });

  const when = openAt ? fmtWIB(openAt) : '<i>belum diketahui — poll simulasi on-chain</i>';
  let protectText = '';
  if (isUnlimited) {
    protectText = '🛡 Proteksi harga: <b>nonaktif (unlimited)</b>';
  } else if (maxPriceWei != null) {
    const label = maxPriceWei === 0n ? 'FREE (0 ETH)' : `${ethers.formatEther(maxPriceWei)} ETH`;
    protectText = `🛡 Proteksi harga: max <b>${label}</b>${isAutoProtect ? ' <i>(auto-lock harga awal)</i>' : ''}`;
  } else {
    protectText = '🛡 Proteksi harga: <i>belum terdeteksi (gunakan max:&lt;harga&gt; untuk menetapkan batas)</i>';
  }

  await sendHtml(bot, msg.chat.id, [
    `👀 <b>Job #${job.id} — pantau buka</b>`,
    '━━━━━━━━━━━━━━━━━━━━',
    `📄 <code>${escHtml(target.contract)}</code>`,
    `🔗 ${escHtml(target.chain)}  ·  🎯 × ${job.amount}  ·  👛 ${chosen.length} wallet`,
    ...(stageLabel ? [`🎟 ${escHtml(stageLabel)}`] : []),
    protectText,
    `⏰ ${when}`,
  ].join('\n'));

  streamMint(msg.chat.id, target, (onEvent) => {
    job.status = 'running';
    return mintWhenOpen(target, chosen, onEvent, {
      signal: job.controller.signal,
      maxPriceWei: isUnlimited ? null : maxPriceWei,
    });
  }, chosen.length).then((r) => { job.status = r.ok === r.total ? 'done' : (r.ok ? 'partial' : 'reverted'); })
    .catch((e) => {
      if (job.controller.signal.aborted) return;
      job.status = 'failed';
      safeSend(msg.chat.id, `❌ job #${job.id}: ${e.message}`);
    })
    .finally(() => { setTimeout(() => jobs.delete(job.id), 60_000); });
}));

bot.onText(/^\/jobs$/, guard(async (msg) => {
  const active = [...jobs.values()];
  if (!active.length) { await bot.sendMessage(msg.chat.id, '📭 tidak ada job'); return; }
  await sendHtml(bot, msg.chat.id, [`📋 <b>JOBS — ${active.length}</b>`, '━━━━━━━━━━━━━━━━━━━━', ...active.map(fmtJob)].join('\n'));
}));

bot.onText(/^\/cancel\s+(\S+)/, guard(async (msg, match) => {
  const id = match[1].trim().replace(/^#/, '');
  const job = jobs.get(id);
  if (!job) { await bot.sendMessage(msg.chat.id, `no job #${id}`); return; }
  job.controller.abort();
  job.status = 'cancelled';
  jobs.delete(job.id);
  await bot.sendMessage(msg.chat.id, `🛑 cancelled job #${job.id}`);
}));

// Polling error handler with auto-recovery. Network blips (ETIMEDOUT, ENOTFOUND,
// EFATAL, socket hang up) can silently stop the poll loop; detect them and
// restart polling with backoff so an unstable connection self-heals.
let pollRestarting = false;
bot.on('polling_error', async (e) => {
  const msg = e?.message || String(e);
  console.error('[poll]', msg);
  const transient = /ETIMEDOUT|ENOTFOUND|ECONNRESET|EAI_AGAIN|EFATAL|socket hang up|network|timeout|aggregate/i.test(msg);
  if (!transient || pollRestarting) return;
  pollRestarting = true;
  try {
    await bot.stopPolling().catch(() => {});
    await new Promise((r) => setTimeout(r, 3000));
    await bot.startPolling().catch((err) => console.error('[poll] restart failed:', err?.message));
    console.error('[poll] polling restarted after transient error');
  } finally {
    pollRestarting = false;
  }
});

// Last-resort guard: an unexpected async error (e.g. a background sendMessage
// to a blocked user) must be logged, not crash the whole bot.
process.on('unhandledRejection', (e) => console.error('[unhandled]', e?.message || e));
process.on('uncaughtException', (e) => console.error('[uncaught]', e?.message || e));

console.log(`[BOT] up as ${wallet.address}`);
console.log(`[BOT] allowed users: ${ALLOWED.length ? ALLOWED.join(', ') : '(none — set ALLOWED_USER_IDS)'}`);
