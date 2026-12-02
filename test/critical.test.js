import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

import { mintMany } from '../src/mint.js';
import { mintWhenOpen } from '../src/schedule.js';
import { unitToWei, getDropStages } from '../src/opensea-drop.js';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('mintMany captures failure even for single wallet without rejecting', async () => {
  const wallet = ethers.Wallet.createRandom();
  const events = [];
  const res = await mintMany(
    { contract: '0x1111111111111111111111111111111111111111', chain: 'unknown-test-chain', amount: 1 },
    [wallet],
    (ev) => events.push(ev),
  );
  assert.equal(res.length, 1);
  assert.equal(res[0].status, 'error');
  assert.equal(res[0].wallet, wallet.address);
  assert.match(res[0].error, /unknown chain/);
  assert.ok(events.some((e) => e.stage === 'wallet_error' && e.wallet === wallet.address));
});

test('mintWhenOpen never re-mints wallet 1 when wallet 2 fails', async () => {
  let w1Calls = 0;
  let w2Calls = 0;
  const mockMintOne = async (_target, wallet) => {
    if (wallet.address === '0xW1') {
      w1Calls += 1;
      return { wallet: '0xW1', status: 'success', hash: '0xabc' };
    }
    w2Calls += 1;
    throw new Error('simulation revert: NotEligible');
  };
  // Even if an injected mintMany throws, mintWhenOpen must not loop and re-mint w1.
  const throwingMintMany = async (target, wallets, onEvent, opts) => {
    return [await mockMintOne(target, wallets[0], onEvent, opts)];
  };

  const results = await mintWhenOpen(
    { contract: '0x1111111111111111111111111111111111111111', chain: 'base', amount: 1 },
    [{ address: '0xW1' }, { address: '0xW2' }],
    () => {},
    {
      startAtUnix: Math.floor(Date.now() / 1000) - 1,
      maxPriceWei: null,
      pollMs: 10,
      timeoutMs: 80,
      mintOne: mockMintOne,
      mintMany: throwingMintMany,
    },
  );

  assert.equal(w1Calls, 1);
  assert.equal(w2Calls, 1);
  assert.equal(results.length, 2);
  assert.equal(results[0].status, 'success');
  assert.equal(results[1].status, 'error');
});

test('mint-cli handles --max-price without ReferenceError: ethers is not defined', async () => {
  const cliPath = path.join(ROOT, 'src', 'mint-cli.js');
  const dummyPk = '0x' + '11'.repeat(32);
  const { stdout } = await execFileAsync(
    process.execPath,
    [cliPath, '--max-price', '0.01', '0x1111111111111111111111111111111111111111', 'nonexistent-chain'],
    {
      cwd: os.tmpdir(),
      env: {
        PATH: process.env.PATH,
        PRIVATE_KEY: dummyPk,
        PRIVATE_KEYS: '',
        WALLETS_FILE: path.join(os.tmpdir(), 'definitely-missing-wallets.json'),
      },
    },
  );
  assert.match(stdout, /\[PROTECT\] max price cap: 0\.01 ETH/);
  assert.match(stdout, /\[DONE\] 0\/1 minted/);
});

test('unitToWei converts floats, over-precise strings, and scientific notation accurately', () => {
  assert.equal(unitToWei(0), 0n);
  assert.equal(unitToWei('.5'), 500000000000000000n);
  assert.equal(unitToWei(0.07), 70000000000000000n);
  assert.equal(unitToWei(1.005), 1005000000000000000n);
  assert.equal(unitToWei(0.29), 290000000000000000n);
  assert.equal(unitToWei(1e-7), 100000000000n);
  assert.equal(unitToWei('0.00030000000000000004'), 300000000000000n);
  assert.equal(unitToWei(null), null);
});

test('getDropStages converts OpenSea prices >= 0.01 ETH without float rounding drift', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      data: {
        dropBySlug: {
          __typename: 'Erc721SeaDropV1',
          stages: [
            {
              stageIndex: 0,
              label: 'Public stage',
              startTime: '2099-01-01T00:00:00Z',
              endTime: null,
              price: { token: { unit: 1.005, symbol: 'ETH' } },
            },
          ],
        },
      },
    }), { status: 200 });

    const stages = await getDropStages('test-drop');
    assert.equal(stages.stages[0].priceWei, 1005000000000000000n);
  } finally {
    globalThis.fetch = origFetch;
  }
});
