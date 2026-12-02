import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { escHtml, htmlLink, sendHtml } from '../src/format.js';
import { mintWhenOpen, parseWhen } from '../src/schedule.js';
import { mintOne, autoGas, assertScatterPaymentProtection, executeSimulatedMint } from '../src/mint.js';
import { fetchWithTimeout } from '../src/http.js';
import { checkAllowlist, clearAllowlistCache } from '../src/allowlist.js';
import { buildOpenseaMint, clearOpenseaHashCache } from '../src/opensea-drop.js';
import { getSessionCookies, hasCachedSession } from '../src/opensea-auth.js';
import { parseTarget } from '../src/parse.js';
import { selectWallets } from '../src/wallets.js';

test('escHtml and htmlLink escape Telegram HTML safely inside and outside tags', () => {
  assert.equal(escHtml('cool_nft*2 <v1> & "test"'), 'cool_nft*2 &lt;v1&gt; &amp; &quot;test&quot;');
  assert.equal(htmlLink('a<b>', 'https://example.com/?a=1&b=2'), '<a href="https://example.com/?a=1&amp;b=2">a&lt;b&gt;</a>');
});

test('sendHtml falls back to plain text when Telegram rejects HTML markup', async () => {
  const calls = [];
  const mockBot = {
    async sendMessage(_chatId, text, opts) {
      calls.push({ text, opts });
      if (opts?.parse_mode === 'HTML') {
        throw new Error("ETELEGRAM: 400 Bad Request: can't parse entities: Unsupported start tag");
      }
      return { message_id: 99, text };
    },
  };
  const res = await sendHtml(mockBot, 123, '<b>unclosed', { disable_web_page_preview: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].opts.parse_mode, 'HTML');
  assert.equal(calls[1].opts.parse_mode, undefined);
  assert.equal(calls[1].opts.disable_web_page_preview, true);
  assert.equal(res.message_id, 99);
});

test('mintWhenOpen aborts immediately on translated OpenSea fatal errors', async () => {
  for (const msg of [
    'opensea: saldo tidak cukup',
    'opensea: wallet tidak eligible',
    'opensea: jatah mint habis (sudah mint maksimal)',
  ]) {
    let calls = 0;
    await assert.rejects(
      mintWhenOpen(
        { contract: '0x1111111111111111111111111111111111111111', chain: 'base', amount: 1 },
        [{ address: '0xW1' }],
        () => {},
        {
          startAtUnix: Math.floor(Date.now() / 1000) - 1,
          maxPriceWei: null,
          pollMs: 10,
          timeoutMs: 100,
          mintOne: async () => { calls += 1; throw new Error(msg); },
        },
      ),
      new RegExp(msg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );
    assert.equal(calls, 1);
  }
});

test('mintOne skips unauthenticated OpenSea request when session is already cached', async () => {
  const wallet = ethers.Wallet.createRandom();
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
  const jwt = `hdr.${payload}.sig`;
  const origFetch = globalThis.fetch;
  let gqlCalls = 0;

  try {
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('/siwe/nonce')) {
        return new Response(JSON.stringify({ nonce: 'testnonce123' }), { status: 200 });
      }
      if (String(url).includes('/siwe/verify')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'set-cookie': `access_token=${jwt}; Path=/` },
        });
      }
      if (String(url).includes('gql.opensea.io')) {
        gqlCalls += 1;
        assert.match(init?.headers?.cookie || '', new RegExp(`access_token=${jwt}`));
        return new Response(JSON.stringify({
          data: {
            swap: {
              actions: [{
                __typename: 'MintAction',
                transactionSubmissionData: {
                  to: '0x00005EA00Ac477B1030CE78506496e8C2dE24bf5',
                  data: '0x161ac21f',
                  value: '1000000000000000',
                  chain: { networkId: 8453, identifier: 'base' },
                },
              }],
            },
          },
        }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    assert.equal(hasCachedSession(wallet), false);
    await getSessionCookies(wallet);
    assert.equal(hasCachedSession(wallet), true);

    await assert.rejects(
      mintOne(
        { source: 'opensea', slug: 'test-drop', contract: '0x1111111111111111111111111111111111111111', chain: 'base', amount: 1 },
        wallet,
        () => {},
        { maxPriceWei: 0n },
      ),
      /proteksi harga/,
    );
    assert.equal(gqlCalls, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('autoGas preserves 2x baseFee headroom without 4x doubling and keeps 0n L2 priority fee', async () => {
  const mainnetProvider = {
    async getFeeData() {
      return {
        maxFeePerGas: 41_000_000_000n, // ethers v6: 2 * 20 gwei + 1 gwei
        maxPriorityFeePerGas: 1_000_000_000n,
      };
    },
    async estimateGas() {
      return 100_000n;
    },
  };
  const g1 = await autoGas(mainnetProvider, {});
  assert.equal(g1.gasLimit, 120_000n);
  assert.equal(g1.maxPriorityFeePerGas, 1_100_000_000n);
  assert.equal(g1.maxFeePerGas, 41_100_000_000n);

  const l2Provider = {
    async getFeeData() {
      return { maxFeePerGas: 2_000_000n, maxPriorityFeePerGas: 0n };
    },
    async estimateGas() {
      return 150_000n;
    },
  };
  const g2 = await autoGas(l2Provider, {});
  assert.equal(g2.maxPriorityFeePerGas, 0n);
  assert.equal(g2.maxFeePerGas, 2_000_000n);
});

test('assertScatterPaymentProtection blocks ERC20-priced mints exceeding maxPriceWei', async () => {
  const builtUsdc = {
    value: 0n,
    erc20s: [{ address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', amount: '25000000' }], // 25 USDC (6 dec)
  };
  await assert.rejects(
    assertScatterPaymentProtection({
      built: builtUsdc,
      maxPriceWei: 0n,
      getDecimals: async () => 6,
      context: 'scatter',
    }),
    /proteksi harga.*ERC20/,
  );
  await assert.rejects(
    assertScatterPaymentProtection({
      built: builtUsdc,
      maxPriceWei: ethers.parseEther('10'),
      getDecimals: async () => 6,
      context: 'scatter',
    }),
    /25\.0 ETH/,
  );
  await assertScatterPaymentProtection({
    built: builtUsdc,
    maxPriceWei: ethers.parseEther('25'),
    getDecimals: async () => 6,
    context: 'scatter',
  });
});

test('mintScatter handles scientific-notation token_price without listPriceEth crash', async () => {
  const wallet = ethers.Wallet.createRandom();
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('eligible-invite-lists')) {
        return new Response(JSON.stringify([
          { id: '1', name: 'Public', token_price: '1e-7', currency_symbol: 'ETH', currency_address: ethers.ZeroAddress },
        ]), { status: 200 });
      }
      if (String(url).includes('/mint')) {
        return new Response(JSON.stringify({
          mintTransaction: { to: '0x1111111111111111111111111111111111111111', value: '100000000000', data: '0x' },
          erc20s: [],
        }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };
    await assert.rejects(
      mintOne(
        { source: 'scatter', slug: 's', contract: '0x1111111111111111111111111111111111111111', chain: 'base', amount: 1 },
        wallet,
        () => {},
        { maxPriceWei: 0n },
      ),
      /proteksi harga/,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('fetchWithTimeout attaches an AbortSignal and aborts slow requests', async () => {
  const origFetch = globalThis.fetch;
  try {
    let seenSignal = null;
    globalThis.fetch = async (_url, init) => {
      seenSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')));
      });
    };
    await assert.rejects(fetchWithTimeout('https://example.invalid/slow', {}, 25));
    assert.ok(seenSignal instanceof AbortSignal);
    assert.equal(seenSignal.aborted, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('checkAllowlist caches event logs and tree fetch per (seadrop, contract, root)', async () => {
  const origFetch = globalThis.fetch;
  const seadrop = '0x00005EA00Ac477B1030CE78506496e8C2dE24bf5';
  const nft = '0x2222222222222222222222222222222222222222';
  const root = '0x' + 'aa'.repeat(32);
  const w1 = '0x3333333333333333333333333333333333333333';
  const w2 = '0x4444444444444444444444444444444444444444';
  const iface = new ethers.Interface([
    'event AllowListUpdated(address indexed nftContract, bytes32 indexed previousMerkleRoot, bytes32 indexed newMerkleRoot, string[] publicKeyURI, string allowListURI)',
  ]);
  const encodedLog = iface.encodeEventLog('AllowListUpdated', [nft, ethers.ZeroHash, root, [], 'https://cdn.example/tree.json']);
  let getLogsCount = 0;
  let fetchCount = 0;
  const provider = {
    async getLogs() {
      getLogsCount += 1;
      return [{ topics: encodedLog.topics, data: encodedLog.data }];
    },
  };

  clearAllowlistCache();
  try {
    globalThis.fetch = async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({
        allowList: [{ address: w1, mintParams: { mintPrice: '0', maxTotalMintableByWallet: 2 }, proof: ['0x' + '11'.repeat(32)] }],
      }), { status: 200 });
    };

    const r1 = await checkAllowlist(seadrop, nft, w1, provider, root);
    const r2 = await checkAllowlist(seadrop, nft, w2, provider, root);
    assert.equal(r1.eligible, true);
    assert.equal(r2.eligible, false);
    assert.equal(getLogsCount, 1);
    assert.equal(fetchCount, 1);
  } finally {
    globalThis.fetch = origFetch;
    clearAllowlistCache();
  }
});

test('buildOpenseaMint handles HTTP 200 PERSISTED_QUERY_NOT_FOUND via APQ and caches hash', async () => {
  const origFetch = globalThis.fetch;
  const requests = [];
  clearOpenseaHashCache();
  try {
    globalThis.fetch = async (url, init) => {
      const method = init?.method || 'GET';
      requests.push({ method, url: String(url), body: init?.body ? JSON.parse(init.body) : null });
      if (method === 'GET' && String(url).includes('f13295cbe1dabcf1c58d8280ecc15e5ee7b04425b539e0c5261a8e4b2693d9d0')) {
        return new Response(JSON.stringify({
          errors: [{ message: 'PersistedQueryNotFound', extensions: { code: 'PERSISTED_QUERY_NOT_FOUND' } }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        data: {
          swap: {
            actions: [{
              __typename: 'MintAction',
              transactionSubmissionData: {
                to: '0x00005EA00Ac477B1030CE78506496e8C2dE24bf5',
                data: '0x161ac21f',
                value: '0',
                chain: { networkId: 8453, identifier: 'base' },
              },
            }],
          },
        },
      }), { status: 200 });
    };

    const args = {
      slug: 's',
      minterAddress: '0x1111111111111111111111111111111111111111',
      contract: '0x2222222222222222222222222222222222222222',
      chain: 'base',
      quantity: 1,
    };
    await buildOpenseaMint(args);
    await buildOpenseaMint(args);

    assert.equal(requests.length, 3);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[1].method, 'POST');
    assert.equal('capabilities' in requests[1].body.variables, false);
    assert.equal(requests[2].method, 'GET');
    assert.ok(requests[2].url.includes(requests[1].body.extensions.persistedQuery.sha256Hash));
  } finally {
    globalThis.fetch = origFetch;
    clearOpenseaHashCache();
  }
});

test('parseTarget handles opensea /item/, hyphenated Zora chains, and chain before address', () => {
  const osItem = parseTarget('https://opensea.io/item/base/0x1111111111111111111111111111111111111111/7 x2');
  assert.deepEqual(osItem, {
    source: 'opensea',
    chain: 'base',
    contract: '0x1111111111111111111111111111111111111111',
    tokenId: '7',
    amount: 2,
  });

  const zoraHyphen = parseTarget('https://zora.co/collect/zora-network:0x1111111111111111111111111111111111111111/5');
  assert.deepEqual(zoraHyphen, {
    source: 'zora',
    chain: 'zora-network',
    contract: '0x1111111111111111111111111111111111111111',
    tokenId: '5',
    amount: 1,
  });

  const chainFirst = parseTarget('base 0x1111111111111111111111111111111111111111 3');
  assert.deepEqual(chainFirst, {
    source: 'direct',
    contract: '0x1111111111111111111111111111111111111111',
    chain: 'base',
    amount: 3,
  });
});

test('selectWallets deduplicates indices and rejects fully out-of-range comma specs', () => {
  assert.deepEqual(selectWallets(['w1', 'w2', 'w3'], '1,1,3,1'), ['w1', 'w3']);
  assert.throws(() => selectWallets(['w1', 'w2'], '9,10'), /invalid wallet indices/);
});

test('parseWhen validates HH:MM and interprets naive ISO timestamps as WIB', () => {
  assert.throws(() => parseWhen('25:99'), /cannot parse time/);
  assert.equal(parseWhen('2026-08-12T14:00'), parseWhen('2026-08-12T14:00:00+07:00'));
  assert.equal(parseWhen('2026-08-12 14:00'), parseWhen('2026-08-12T07:00:00Z'));
});

test('executeSimulatedMint includes wallet address in result and tags multi-wallet first attempt', async () => {
  const events = [];
  const addr = '0x1111111111111111111111111111111111111111';
  const mockProvider = {
    async call() { return '0x'; },
    async getFeeData() { return { maxFeePerGas: 2_000_000n, maxPriorityFeePerGas: 0n }; },
    async estimateGas() { return 100_000n; },
  };
  const mockSigner = {
    address: addr,
    async sendTransaction() {
      return {
        hash: '0xdeadbeef',
        async wait() { return { blockNumber: 42, gasUsed: 90_000n, status: 1 }; },
      };
    },
  };
  const res = await executeSimulatedMint({
    target: { contract: '0x2222222222222222222222222222222222222222', chain: 'base' },
    signer: mockSigner,
    provider: mockProvider,
    txRequest: { to: '0x2222222222222222222222222222222222222222', from: addr, data: '0x', value: 0n },
    fnLabel: 'mint()',
    price: 0n,
    amount: 1,
    onEvent: (ev) => events.push(ev),
  });
  assert.equal(res.wallet, addr);
  assert.equal(res.status, 'success');
  assert.equal(events.find((e) => e.stage === 'done').wallet, addr);

  const schedEvents = [];
  const out = await mintWhenOpen(
    { contract: '0x2222222222222222222222222222222222222222', chain: 'base', amount: 1 },
    [{ address: '0xW1' }, { address: '0xW2' }],
    (ev) => schedEvents.push(ev),
    {
      startAtUnix: Math.floor(Date.now() / 1000) - 1,
      maxPriceWei: null,
      mintOne: async (_t, w, onEv) => {
        onEv({ stage: 'sent', hash: '0x1' });
        return { wallet: w.address, status: 'success', hash: '0x1' };
      },
      mintMany: async (_t, ws) => ws.map((w) => ({ wallet: w.address, status: 'success', hash: '0x2' })),
    },
  );
  assert.equal(out.length, 2);
  assert.equal(schedEvents.find((e) => e.stage === 'sent').wallet, '0xW1');
});
