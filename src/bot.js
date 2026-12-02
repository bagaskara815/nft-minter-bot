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
import { escMd, escUrl, sendMd } from './format.js';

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
  return `${dot} *#${j.id}* ${j.mode} — \`${j.contract.slice(0, 8)}…\` × ${j.amount}${w}${p}\n     ${j.chain} · ${when} · _${j.status}_`;
}

bot.onText(/^\/start$|^\/help$/, guard(async (msg) => {
  await bot.sendMessage(msg.chat.id, [
    '🤖 *NFT MINTER BOT*',
    '━━━━━━━━━━━━━━━━━━━━',
    '',
    '⚡ *Mint*',
    '`/mint` (`/m`) `<url|contract> [chain] [amount] [max:price]` — mint sekarang',
    '`/mintat` (`/ma`) `<time> | <target> … [max:price]` — mint terjadwal',
    '`/mintopen` (`/mo`) `<target> … [max:price]` — mint saat buka',
    '',
    '🛡 *Proteksi Harga* (cegah bait-and-switch / kenaikan harga)',
    '   `max:0.01` · `max:free` · `max:0.05total` · `max:any` (unlimited)',
    '   _Default di /mintopen: auto-lock ke harga awal yang terdeteksi._',
    '',
    '🔍 *Info & Job*',
    '`/check` (`/c`) `<target>` — cek drop + eligibility (no send)',
    '`/jobs` · `/cancel <id>` — kelola job terjadwal',
    '`/wallet` — daftar wallet + saldo',
    '',
    '⏱ *Waktu*  ISO `2026-08-12T14:00`, unix, `in 5m`, `30s`, `2h`, `HH:MM` (WIB)',
    '👛 *Wallets*  default primary. `wallets:all` · `wallets:3` · `wallets:1,2`',
    '',
    '🔗 *Chains*  ethereum · base · polygon · arbitrum · optimism · zora · bsc · avalanche · bera · peaq · robinhood · ink · arc · elysium',
    '🧠 Auto-detect: mint fn · harga · gas · Seadrop v1/v2 · allowlist',
  ].join('\n'), { parse_mode: 'Markdown' });
}));

bot.onText(/^\/wallet$/, guard(async (msg) => {
  const chains = Object.keys(CHAIN_IDS);
  const lines = [`👛 *WALLETS — ${WALLETS.length}*`, '━━━━━━━━━━━━━━━━━━━━', ''];
  for (let i = 0; i < WALLETS.length; i++) {
    const w = WALLETS[i];
    const bals = await Promise.allSettled(chains.map(async (chain) => {
      const bal = await getProvider(chain).getBalance(w.address);
      return { chain, bal };
    }));
    // Only show chains with a non-zero balance to keep it compact.
    const nonzero = bals
      .filter((r) => r.status === 'fulfilled' && r.value.bal > 0n)
      .map((r) => `${r.value.chain} *${ethers.formatEther(r.value.bal)}*`);
    const label = i === 0 ? ' 🔑 primary' : '';
    lines.push(`*${i + 1}.*${label} \`${w.address}\``);
    lines.push(`     💰 ${nonzero.length ? nonzero.join('  ·  ') : '_saldo 0 di semua chain_'}`, '');
  }
  await sendMd(bot, msg.chat.id, lines.join('\n'));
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
    '🔍 *COLLECTION CHECK*',
    '━━━━━━━━━━━━━━━━━━━━',
    `📄 \`${target.contract}\``,
    `🔗 ${target.chain}  ·  🎯 mint × ${amount}`,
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
      lines.push(`⚙️  *OpenSea Drop* — ${escMd(title)}${meta?.verified ? ' ✔️' : ''}`);
      const links = [];
      if (meta?.website) links.push(`[Website](${escUrl(meta.website)})`);
      if (meta?.twitter) links.push(`[Twitter](${escUrl(meta.twitter)})`);
      if (meta?.discord) links.push(`[Discord](${escUrl(meta.discord)})`);
      if (meta?.telegram) links.push(`[Telegram](${escUrl(meta.telegram)})`);
      links.push(`[explorer](${escUrl(explorerUrl(target.chain, '').replace(/\/tx\/$/, '/address/') + target.contract)})`);
      lines.push(`🔗 ${links.join('  ·  ')}`);
      if (meta?.owner) {
        const oUrl = explorerUrl(target.chain, '').replace(/\/tx\/$/, '/address/') + meta.owner;
        lines.push(`👤 deployer: [${meta.owner.slice(0, 10)}…${meta.owner.slice(-4)}](${escUrl(oUrl)})`);
      }
      const maxSup = st?.maxSupply ?? meta?.totalSupply ?? null;
      const supText = fmtSupply(maxSup, st?.totalSupply);
      if (supText) lines.push(`📦 supply: ${supText}`);
      lines.push('', '🎬 *Stages (WIB)*');
      for (const s of drop.stages) {
        const price = s.priceUnit ? `${s.priceUnit} ${escMd(s.symbol)}` : 'FREE';
        const when = s.startTime ? (s.startTime > now ? fmtWIB(s.startTime) : '*🟢 BUKA*') : '—';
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
          `${tag} *${escMd(s.label || `stage ${s.stageIndex}`)}*`,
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
      lines.push('', '━━━━━━━━━━━━━━━━━━━━', `👛 *Eligibility — ${chosen.length} wallet*`);
      for (const w of chosen) {
        try {
          const cookie = await getSessionCookies(w.connect(provider));
          const elig = await getDropEligibility(target.slug, w.address, cookie);
          if (!elig || !elig.authed) {
            lines.push(`⚠️ \`${w.address.slice(0, 10)}…\`  eligibility tak terbaca (login OK, resolver null)`);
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
              const price = s.priceUnit != null ? (s.priceUnit ? `${s.priceUnit} ${escMd(s.symbol)}` : 'FREE') : '';
              // Per-stage competition: allowlist members vs other tracked wallets.
              const bits = [];
              if (s.allowlistMemberCount != null) bits.push(`allowlist ${s.allowlistMemberCount}`);
              const others = elig.otherEligibleByStage?.[s.stageIndex];
              if (others != null) bits.push(`+${others} wallet lain eligible`);
              return `${escMd(label)}${price ? ` (${price})` : ''}${bits.length ? ` — ${bits.join(', ')}` : ''}`;
            });
            lines.push(`✅ \`${w.address.slice(0, 10)}…\`  eligible:`, ...parts.map((p) => `  - ${p}`));
          } else {
            lines.push(`⚪ \`${w.address.slice(0, 10)}…\`  tidak eligible stage apa pun`);
          }
        } catch (e) {
          lines.push(`❌ \`${w.address.slice(0, 10)}…\`  gagal cek: ${escMd(e.message)}`);
        }
      }
      await sendMd(bot, msg.chat.id, lines.join('\n'), { disable_web_page_preview: true });
      return;
    }
    // Not an OS2 drop (older Seadrop-direct) → fall through to Seadrop checks.
  }

  // Scatter.art collections: list mint lists + per-wallet eligibility.
  if (target.source === 'scatter') {
    const col = target.scatter;
    const scLinks = [];
    if (col?.website) scLinks.push(`[Website](${escUrl(col.website)})`);
    if (col?.twitter) scLinks.push(`[Twitter](${escUrl(col.twitter)})`);
    if (col?.discord) scLinks.push(`[Discord](${escUrl(col.discord)})`);
    if (col?.opensea) scLinks.push(`[OpenSea](${escUrl(col.opensea)})`);
    lines.push(`⚙️  *Scatter* — ${escMd(col?.name || target.slug)}`);
    if (scLinks.length) lines.push(`🔗 ${scLinks.join('  ·  ')}`);
    if (col?.creator) {
      const cUrl = explorerUrl(target.chain, '').replace(/\/tx\/$/, '/address/') + col.creator;
      lines.push(`👤 deployer: [${col.creator.slice(0, 10)}…${col.creator.slice(-4)}](${escUrl(cUrl)})`);
    }
    const supText = fmtSupply(col?.maxItems, col?.numItems);
    if (supText) lines.push(`📦 supply: ${supText}`);
    lines.push(
      '',
      '━━━━━━━━━━━━━━━━━━━━',
      `👛 *Eligibility — ${chosen.length} wallet*`,
    );
    for (const w of chosen) {
      const lists = await getEligibleLists(target.slug, w.address);
      const best = pickBestList(lists);
      if (!best) {
        lines.push(`⚪ \`${w.address.slice(0, 10)}…\`  →  _tidak eligible list apa pun_`);
        continue;
      }
      const priceLabel = best.token_price === '0' ? 'FREE' : `${best.token_price} ${escMd(best.currency_symbol || '')}`.trim();
      const others = lists.length > 1 ? ` (+${lists.length - 1} list lain)` : '';
      lines.push(`✅ \`${w.address.slice(0, 10)}…\`  →  *${escMd(best.name)}*  ·  ${priceLabel}${others}`);
    }
    await sendMd(bot, msg.chat.id, lines.join('\n'), { disable_web_page_preview: true });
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
      ? `⏳ buka dalam *${fmtDuration(drop.startTime - now)}*`
      : (active ? '🟢 *SEDANG BUKA*' : '🔴 sudah tutup');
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
      `⚙️  Seadrop *${sd.version}*  ·  ${active ? '🟢 ACTIVE' : '🔴 inactive'}`,
      countdown,
    );
    const supText = fmtSupply(st?.maxSupply, st?.totalSupply);
    if (supText) lines.push(`📦 supply: ${supText}`);
    lines.push(
      '',
      '💰 *Harga*',
      `    ${ethers.formatEther(drop.mintPrice)} ETH / unit`,
      `    ${ethers.formatEther(drop.mintPrice * BigInt(amount))} ETH total (× ${amount})`,
      '',
      '🕒 *Jadwal (WIB)*',
      `    buka   ${fmtWIB(drop.startTime)}`,
      `    tutup  ${drop.endTime ? fmtWIB(drop.endTime) : 'tanpa batas'}`,
      `    window ${window}`,
      '',
      '📋 *Aturan*',
      `    max/wallet  ${drop.maxPerWallet}`,
      `    mekanisme   ${gates.join(', ')}`,
    );

    // Warn when eligibility is off-chain (signed / token-gated). The bot can
    // only mint public + merkle allowlist; signed/GTD need OpenSea's signature.
    if (hasSigned || hasGated) {
      lines.push('', '⚠️ *Eligibility off-chain*');
      if (hasSigned) lines.push('    🔏 signed mint — signature diterbitkan server OpenSea per wallet.');
      if (hasGated) lines.push('    🎫 token-gated — butuh token syarat di wallet.');
      lines.push(
        '    Bot *tidak bisa* baca eligibility ini on-chain (bukan merkle).',
        '    Wallet yang eligible di OpenSea *tidak* terdeteksi di sini.',
        '    Mint signed/GTD: pakai OpenSea UI, atau tunggu window public.',
      );
    }

    // Per-wallet MERKLE eligibility only (the part the bot can resolve).
    lines.push('', '━━━━━━━━━━━━━━━━━━━━', `👛 *Eligibility merkle — ${chosen.length} wallet*`);
    if (root) {
      for (const w of chosen) {
        const al = await checkAllowlist(sd.seadrop, target.contract, w.address, provider, root);
        if (al.eligible) {
          const alPrice = ethers.formatEther(al.mintParams[0]);
          lines.push(`✅ \`${w.address.slice(0, 10)}…\`  →  allowlist  ·  ${alPrice} ETH  ·  max ${al.mintParams[1]}`);
        } else {
          lines.push(`⚪ \`${w.address.slice(0, 10)}…\`  →  ${escMd(al.reason || 'tidak di merkle allowlist')}`);
        }
      }
    } else if (hasSigned || hasGated) {
      lines.push('_tidak ada merkle allowlist — eligibility via signed/token-gated (off-chain)_');
    } else {
      lines.push(`🌐 semua ${chosen.length} wallet → *mint public* (tidak ada gate)`);
    }
  } else {
    const st = await tokenStatus(target.contract, provider);
    lines.push('⚙️  *Generic contract* (bukan Seadrop)', '');
    try {
      const fn = await detectMintFunction(target.contract, signer, amount);
      const price = await detectPrice(target.contract, provider, amount);
      lines.push(
        '💰 *Mint*',
        `    fn     \`${fn.sig}\``,
        `    price  ${price != null ? `${ethers.formatEther(price)} ETH` : '_tidak terdeteksi_'}`,
      );
    } catch (e) {
      lines.push(`⚠️  mint fn tak dikenali: _${escMd(e.message)}_`);
    }
    const supText = fmtSupply(st.maxSupply, st.totalSupply);
    if (supText) lines.push('', `📦 supply: ${supText}`);
  }
  await sendMd(bot, msg.chat.id, lines.join('\n'), { disable_web_page_preview: true });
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
  const status = await sendMd(
    bot,
    chatId,
    `⏳ \`${target.contract}\` on ${escMd(target.chain)}${walletCount > 1 ? ` — ${walletCount} wallet` : ''}…`,
  ).catch(() => null);
  const log = [];
  const push = async (line) => {
    if (log[log.length - 1] === line) return;
    log.push(line);
    if (log.length > 14) log.shift();
    if (!status) return;
    await bot.editMessageText(log.join('\n'), {
      chat_id: chatId, message_id: status.message_id, parse_mode: 'Markdown',
    }).catch(() => {});
  };

  const tag = (ev) => (ev.wallet ? ` \`${ev.wallet.slice(0, 8)}\`` : '');
  const onEvent = async (ev) => {
    switch (ev.stage) {
      case 'scheduled': await push(`🕒 dijadwalkan ${ev.wib} — mulai ${fmtDuration(ev.waitMs / 1000)} lagi`); break;
      case 'waiting_open': await push(`⏱ nunggu buka on-chain: ${ev.wib}`); break;
      case 'polling': await push(`🔁 polling tiap ${ev.pollMs}ms sampai buka…`); break;
      case 'still_closed': await push(`🔒 percobaan #${ev.attempts} — ${escMd(ev.lastErr)}`); break;
      case 'target': await push(`🎯${tag(ev)} target \`${ev.contract}\` × ${ev.amount}`); break;
      case 'allowlist': await push(ev.eligible ? `🔐${tag(ev)} allowlist — eligible ✅` : `🌐${tag(ev)} public — _${escMd(ev.reason || 'tak di allowlist')}_`); break;
      case 'price_protect': await push(`🛡 proteksi harga: max ${ev.maxPriceEth} ETH${ev.auto ? ' (auto-lock)' : ''}`); break;
      case 'detected': await push(`🧩${tag(ev)} ${escMd(ev.fn)} — 💰 ${ev.price} ETH`); break;
      case 'gas': await push(`⛽${tag(ev)} gas limit ${ev.gasLimit}`); break;
      case 'sent': await push(`📤${tag(ev)} terkirim \`${ev.hash.slice(0, 14)}…\``); break;
      case 'wallet_error': await push(`❌ \`${ev.wallet.slice(0, 8)}\` ${escMd(ev.error)}`); break;
    }
  };

  const results = await runner(onEvent);
  const arr = Array.isArray(results) ? results : [results];
  const ok = arr.filter((r) => r.status === 'success').length;
  const multi = arr.length > 1;

  const header = multi
    ? (ok === arr.length ? `🎉 *${ok}/${arr.length} MINTED*` : ok ? `📊 *${ok}/${arr.length} MINTED* (${arr.length - ok} gagal)` : `⚠️ *0/${arr.length} — SEMUA GAGAL*`)
    : (arr[0].status === 'success' ? '🎉 *MINTED!*' : arr[0].status === 'error' ? '❌ *GAGAL*' : '⚠️ *REVERTED*');
  const lines = [header, '━━━━━━━━━━━━━━━━━━━━', `📄 \`${target.contract}\``, `🔗 ${escMd(target.chain)}`, ''];
  for (const r of arr) {
    if (r.status === 'error') { lines.push(`❌ \`${r.wallet.slice(0, 10)}…\`  ${escMd(r.error)}`); continue; }
    const mark = r.status === 'success' ? '✅' : '⚠️';
    const who = r.wallet ? `\`${r.wallet.slice(0, 8)}…\`  ` : '';
    lines.push(`${mark} ${who}[${r.hash.slice(0, 12)}…](${escUrl(r.explorer)}) · blok ${r.block}`);
  }
  await sendMd(bot, chatId, lines.join('\n'), { disable_web_page_preview: true });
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
    protectText = '🛡 Proteksi harga: *nonaktif (unlimited)*';
  } else if (maxPriceWei != null) {
    const label = maxPriceWei === 0n ? 'FREE (0 ETH)' : `${ethers.formatEther(maxPriceWei)} ETH`;
    protectText = `🛡 Proteksi harga: max *${label}*${isAutoProtect ? ' _(auto-lock harga awal)_' : ''}`;
  }

  await sendMd(bot, msg.chat.id, [
    `🗓 *Job #${job.id} dijadwalkan*`,
    '━━━━━━━━━━━━━━━━━━━━',
    `📄 \`${target.contract}\``,
    `🔗 ${escMd(target.chain)}  ·  🎯 × ${job.amount}  ·  👛 ${chosen.length} wallet`,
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

  const when = openAt ? fmtWIB(openAt) : '_belum diketahui — poll simulasi on-chain_';
  let protectText = '';
  if (isUnlimited) {
    protectText = '🛡 Proteksi harga: *nonaktif (unlimited)*';
  } else if (maxPriceWei != null) {
    const label = maxPriceWei === 0n ? 'FREE (0 ETH)' : `${ethers.formatEther(maxPriceWei)} ETH`;
    protectText = `🛡 Proteksi harga: max *${label}*${isAutoProtect ? ' _(auto-lock harga awal)_' : ''}`;
  } else {
    protectText = '🛡 Proteksi harga: _belum terdeteksi (gunakan max:<harga> untuk menetapkan batas)_';
  }

  await sendMd(bot, msg.chat.id, [
    `👀 *Job #${job.id} — pantau buka*`,
    '━━━━━━━━━━━━━━━━━━━━',
    `📄 \`${target.contract}\``,
    `🔗 ${escMd(target.chain)}  ·  🎯 × ${job.amount}  ·  👛 ${chosen.length} wallet`,
    ...(stageLabel ? [`🎟 ${escMd(stageLabel)}`] : []),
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
  await sendMd(bot, msg.chat.id, [`📋 *JOBS — ${active.length}*`, '━━━━━━━━━━━━━━━━━━━━', ...active.map(fmtJob)].join('\n'));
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
