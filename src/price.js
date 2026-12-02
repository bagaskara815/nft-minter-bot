// price.js — price detection, parsing, and price protection for mint operations
import { ethers } from 'ethers';
import { getProvider } from './chains.js';
import { detectSeadrop, getPublicDrop, getAllowlistRoot } from './seadrop.js';
import { checkAllowlist } from './allowlist.js';
import { getEligibleLists, pickBestList } from './scatter.js';
import { getDropStages, getEligibleOpenWindow, unitToWei } from './opensea-drop.js';
import { getSessionCookies } from './opensea-auth.js';

export const PRICE_READERS = [
  'function mintPrice() view returns (uint256)',
  'function price() view returns (uint256)',
  'function cost() view returns (uint256)',
  'function PRICE() view returns (uint256)',
  'function publicSalePrice() view returns (uint256)',
];

// Probe standard price reader functions on a contract.
// Returns null when no recognized price getter responds (distinct from 0n = FREE).
export async function detectPrice(contract, provider, amount = 1) {
  for (const sig of PRICE_READERS) {
    try {
      const name = sig.match(/function (\w+)/)[1];
      const c = new ethers.Contract(contract, [sig], provider);
      const p = await c[name]();
      if (typeof p === 'bigint') return p * BigInt(amount);
    } catch { continue; }
  }
  return null;
}

// Extract optional max price specification from command string.
// Supports:
//   --max-price 0.01 | --maxprice 0.01 | max:0.01 | max=0.01 | maxprice:0.01
//   max:free | max:0 | max:0.05/unit | max:0.05total | max:any | max:unlimited
//   p:0.01 | p=0.01
export function extractMaxPriceSpec(input) {
  if (!input || typeof input !== 'string') return { spec: null, rest: input || '' };
  const valPattern = '((?:[0-9]+(?:\\.[0-9]+)?|\\.[0-9]+)(?:eth)?(?:\\/unit|total)?|free|any|none|unlimited)';
  const re = new RegExp(
    `(?:(?:^|(?<=\\s))(?:--max-price|--maxprice)|\\b(?:max-price|maxprice|max))[:=\\s]+${valPattern}\\b|\\bp[:=]${valPattern}\\b`,
    'i'
  );
  const m = input.match(re);
  if (!m) return { spec: null, rest: input.trim() };
  const val = m[1] || m[2];
  const rest = (input.slice(0, m.index) + input.slice(m.index + m[0].length))
    .replace(/\s+/g, ' ').trim();
  return { spec: val.toLowerCase(), rest };
}

// Parse a price spec string into BigInt wei and human-readable formatting.
// amount: number of tokens being minted.
export function parsePriceSpec(spec, amount = 1) {
  if (!spec) return null;
  const s = String(spec).trim().toLowerCase();
  if (['any', 'none', 'unlimited'].includes(s)) {
    return { isUnlimited: true, maxPriceWei: null, maxPriceEth: null, display: 'nonaktif (unlimited)' };
  }
  if (s === 'free' || s === '0' || s === '0eth') {
    return {
      isUnlimited: false,
      maxPriceWei: 0n,
      maxPriceEth: '0',
      unitPriceEth: '0',
      display: 'FREE (0 ETH)',
    };
  }

  const isTotal = s.endsWith('total');
  const clean = s.replace(/eth$/, '').replace(/\/unit$/, '').replace(/total$/, '').trim();
  const num = Number(clean);
  if (Number.isNaN(num) || num < 0) {
    throw new Error(`format batas harga tidak valid: "${spec}"`);
  }

  const qty = BigInt(amount || 1);
  const parsedWei = ethers.parseEther(clean);
  const totalWei = isTotal ? parsedWei : parsedWei * qty;
  const unitWei = isTotal ? totalWei / qty : parsedWei;

  return {
    isUnlimited: false,
    maxPriceWei: totalWei,
    maxPriceEth: ethers.formatEther(totalWei),
    unitPriceEth: ethers.formatEther(unitWei),
    display: `${ethers.formatEther(totalWei)} ETH${qty > 1n ? ` (max ${ethers.formatEther(unitWei)} ETH/unit)` : ''}`,
  };
}

// Assert that actual price does not exceed max allowed price. Throws informative error.
export function assertPriceProtection({ actualPriceWei, maxPriceWei, context = '' }) {
  if (maxPriceWei == null) return;
  if (BigInt(actualPriceWei) > BigInt(maxPriceWei)) {
    const actualEth = ethers.formatEther(actualPriceWei);
    const maxEth = ethers.formatEther(maxPriceWei);
    const ctx = context ? ` [${context}]` : '';
    throw new Error(
      `proteksi harga${ctx}: harga mint (${actualEth} ETH) melebihi batas maksimum (${maxEth} ETH)`
    );
  }
}

// Resolve the current advertised price for a target across OpenSea, Seadrop, Scatter, or Generic.
// Returns { priceWei, priceEth, unitPriceEth, currency, source } or null if unknown.
export async function resolveTargetPrice(target, wallet) {
  const provider = getProvider(target.chain);
  const amount = target.amount || 1;

  // 1. Scatter — price lives on Scatter's invite lists; never fall through to
  // generic detectPrice (which would lock 0n when no list is active yet).
  if (target.source === 'scatter') {
    try {
      const slug = target.scatter?.slug || target.slug;
      const lists = await getEligibleLists(slug, wallet?.address);
      const list = pickBestList(lists);
      if (list) {
        const unitWei = unitToWei(list.token_price ?? 0) ?? 0n;
        const totalWei = unitWei * BigInt(amount);
        return {
          priceWei: totalWei,
          priceEth: ethers.formatEther(totalWei),
          unitPriceEth: ethers.formatEther(unitWei),
          currency: list.currency_symbol || 'ETH',
          source: `scatter "${list.name}"`,
        };
      }
    } catch { /* ignore */ }
    return null;
  }

  // 2. OpenSea Drop
  if (target.source === 'opensea' && target.slug) {
    if (wallet) {
      try {
        const cookie = await getSessionCookies(wallet);
        const win = await getEligibleOpenWindow(target.slug, wallet.address, cookie);
        if (win && win.priceUnit != null) {
          const unitWei = unitToWei(win.priceUnit);
          if (unitWei != null) {
            const totalWei = unitWei * BigInt(amount);
            return {
              priceWei: totalWei,
              priceEth: ethers.formatEther(totalWei),
              unitPriceEth: ethers.formatEther(unitWei),
              currency: win.symbol || 'ETH',
              source: `opensea ${win.stageType || 'stage'} #${win.stageIndex}`,
            };
          }
        }
      } catch { /* ignore */ }
    }
    try {
      const drop = await getDropStages(target.slug);
      if (drop) {
        const now = Math.floor(Date.now() / 1000);
        const activeOrUpcoming = (drop.stages || []).filter(
          (s) => s.endTime === 0 || s.endTime > now
        );
        const pub = activeOrUpcoming.find(
          (s) => s.stageType === 'PUBLIC_SALE' || /\bpublic\b/i.test(s.label || '')
        ) || (activeOrUpcoming.length === 1
          && !/gtd|allowlist|allow list|presale|signed|holder|wl\b|whitelist|fcfs\b/i.test(activeOrUpcoming[0].label || '')
          ? activeOrUpcoming[0]
          : null);
        if (!pub) return null;
        const unitWei = pub.priceWei ?? 0n;
        const totalWei = unitWei * BigInt(amount);
        return {
          priceWei: totalWei,
          priceEth: ethers.formatEther(totalWei),
          unitPriceEth: ethers.formatEther(unitWei),
          currency: pub.symbol || 'ETH',
          source: `opensea stage #${pub.stageIndex}`,
        };
      }
    } catch { return null; }
  }

  // 3. Seadrop
  try {
    const sd = await detectSeadrop(target.contract, provider);
    if (sd.version) {
      let unitPriceWei = null;
      let src = `seadrop ${sd.version} public`;
      if (wallet) {
        try {
          const root = await getAllowlistRoot(sd.seadrop, target.contract, provider);
          if (root) {
            const al = await checkAllowlist(sd.seadrop, target.contract, wallet.address, provider, root);
            if (al.eligible && al.mintParams?.[0] != null) {
              unitPriceWei = al.mintParams[0];
              src = `seadrop ${sd.version} allowlist`;
            }
          }
        } catch { /* ignore */ }
      }
      if (unitPriceWei == null) {
        const drop = await getPublicDrop(sd.seadrop, target.contract, provider);
        unitPriceWei = drop.mintPrice;
      }
      if (unitPriceWei != null) {
        const totalWei = unitPriceWei * BigInt(amount);
        return {
          priceWei: totalWei,
          priceEth: ethers.formatEther(totalWei),
          unitPriceEth: ethers.formatEther(unitPriceWei),
          currency: 'ETH',
          source: src,
        };
      }
    }
  } catch { /* ignore */ }

  // 4. Generic Contract
  try {
    const totalWei = await detectPrice(target.contract, provider, amount);
    if (totalWei == null) return null;
    return {
      priceWei: totalWei,
      priceEth: ethers.formatEther(totalWei),
      unitPriceEth: ethers.formatEther(totalWei / BigInt(amount || 1)),
      currency: 'ETH',
      source: 'contract',
    };
  } catch {
    return null;
  }
}
