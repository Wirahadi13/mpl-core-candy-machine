import { setComputeUnitLimit } from '@metaplex-foundation/mpl-toolbox';
import {
  assertAccountExists,
  generateSigner,
  publicKey,
  transactionBuilder,
} from '@metaplex-foundation/umi';
import type { Umi } from '@metaplex-foundation/umi';
import test from 'ava';
import {
  fetchAssetV1,
  fetchCandyMachine,
  mintAssetFromCandyMachine,
} from '../src';
import {
  assertSuccessfulMint,
  createCollection,
  createUmi,
  createV2,
} from './_setup';

// C1 PoC: predictable mint index (Core Candy Machine).
// mint_asset.rs computes:
//   seed = u64_le(SlotHashes[12..20]) - Clock.unix_timestamp
//   remainder = seed % (items_available - items_redeemed)
// Both inputs are public chain state observable before execution, so a
// minter can predict which config line they will receive and choose WHEN
// to mint.
//
// For a machine with exactly 2 items remaining, the formula collapses:
// SlotHashes[12..20] as u64 is (first 4 bytes of the most recent slot hash)
// shifted left by 32 bits, hence EVEN, so seed % 2 == unix_timestamp % 2.
// The minter therefore controls the outcome purely by the second they mint
// in: odd second -> remainder 1 -> config line 1, even second -> remainder 0
// -> config line 0. The slot hash is irrelevant in this case, which makes
// the cherry-pick deterministic (no landing-slot race).

const CLOCK_SYSVAR = publicKey(
  'SysvarC1ock11111111111111111111111111111111'
);
const SLOT_HASHES_SYSVAR = publicKey(
  'SysvarS1otHashes11111111111111111111111111111111'
);

function readClockTimestamp(data: Uint8Array): number {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // Clock struct: slot u64, epoch_start_timestamp i64, epoch u64,
  // leader_schedule_epoch u64, unix_timestamp i64 at offset 32.
  return Number(view.getBigInt64(32, true));
}

async function getClockTimestamp(umi: Umi): Promise<number> {
  const account = await umi.rpc.getAccount(CLOCK_SYSVAR);
  assertAccountExists(account);
  return readClockTimestamp(account.data);
}

async function waitForTimestampParity(
  umi: Umi,
  wantOdd: boolean,
  timeoutMs = 20000
): Promise<number> {
  const start = Date.now();
  for (;;) {
    const ts = await getClockTimestamp(umi);
    if ((ts % 2 === 1) === wantOdd) return ts;
    if (Date.now() - start > timeoutMs) {
      throw new Error('timed out waiting for a timestamp with the wanted parity');
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function mintOnce(
  umi: Umi,
  candyMachine: ReturnType<typeof publicKey>,
  collection: ReturnType<typeof publicKey>
) {
  const mint = generateSigner(umi);
  const owner = generateSigner(umi).publicKey;
  const signature = await transactionBuilder()
    .add(setComputeUnitLimit(umi, { units: 400000 }))
    .add(
      mintAssetFromCandyMachine(umi, {
        candyMachine,
        mintAuthority: umi.identity,
        assetOwner: owner,
        asset: mint,
        collection,
      })
    )
    .sendAndConfirm(umi);
  return { mint, owner, signature };
}

test('C1: a minter cherry-picks the rare item by choosing when to mint', async (t) => {
  const umi = await createUmi();

  // RARE case: wait for an odd second, then mint immediately.
  // Predicted remainder = timestamp % 2 = 1 -> config line 1 ("Rare Item").
  for (let trial = 0; trial < 2; trial++) {
    const collection = (await createCollection(umi)).publicKey;
    const candyMachineSigner = await createV2(umi, {
      collection,
      configLines: [
        { name: 'Common Item', uri: 'https://example.com/common.json' },
        { name: 'Rare Item', uri: 'https://example.com/rare.json' },
      ],
    });
    const candyMachine = candyMachineSigner.publicKey;
    const ts = await waitForTimestampParity(umi, true);
    const { mint, owner } = await mintOnce(umi, candyMachine, collection);
    const asset = await fetchAssetV1(umi, mint.publicKey);
    t.log(`RARE trial ${trial}: timestamp=${ts} (odd) minted name=${asset.name}`);
    t.is(asset.name, 'Rare Item');
    await assertSuccessfulMint(t, umi, { mint, owner, name: 'Rare Item' });
    const machine = await fetchCandyMachine(umi, candyMachine);
    t.is(machine.itemsRedeemed, 1n);
  }

  // COMMON case: wait for an even second, then mint immediately.
  // Predicted remainder = timestamp % 2 = 0 -> config line 0 ("Common Item").
  const collection = (await createCollection(umi)).publicKey;
  const candyMachineSigner = await createV2(umi, {
    collection,
    configLines: [
      { name: 'Common Item', uri: 'https://example.com/common.json' },
      { name: 'Rare Item', uri: 'https://example.com/rare.json' },
    ],
  });
  const candyMachine = candyMachineSigner.publicKey;
  const ts = await waitForTimestampParity(umi, false);
  const { mint, owner } = await mintOnce(umi, candyMachine, collection);
  const asset = await fetchAssetV1(umi, mint.publicKey);
  t.log(`COMMON trial: timestamp=${ts} (even) minted name=${asset.name}`);
  t.is(asset.name, 'Common Item');
  await assertSuccessfulMint(t, umi, { mint, owner, name: 'Common Item' });
});

// --- Full-formula verification (general case, >2 items) --------------------
// Recomputes the exact program formula from the EXECUTION-time chain state:
// the SlotHashes entry for (execution slot - 1) and the execution slot's
// timestamp. If the formula reproduces the actually minted config-line
// index, the randomness source is exactly as claimed (slot hash minus
// timestamp), and the pre-mint prediction is only a landing-slot question.

function parseSlotHashes(data: Uint8Array): Map<number, Uint8Array> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = Number(view.getBigUint64(0, true));
  const map = new Map<number, Uint8Array>();
  for (let i = 0; i < count; i++) {
    const off = 8 + i * 40;
    const slot = Number(view.getBigUint64(off, true));
    map.set(slot, data.slice(off + 8, off + 40));
  }
  return map;
}

function predictRemainder(
  mostRecentHash: Uint8Array,
  timestamp: number,
  remaining: number
): number {
  // Program reads bytes 12..20 of the SlotHashes account as u64 LE. Those
  // bytes are the high 4 bytes of the most-recent slot number (zero for all
  // current slot numbers) followed by the first 4 bytes of the hash.
  const h32 =
    BigInt(mostRecentHash[0]) |
    (BigInt(mostRecentHash[1]) << 8n) |
    (BigInt(mostRecentHash[2]) << 16n) |
    (BigInt(mostRecentHash[3]) << 24n);
  const seed = (h32 << 32n) - BigInt(timestamp);
  return Number(seed % BigInt(remaining));
}

async function getBlockTime(slot: number): Promise<number | null> {
  // The local validator always listens on 127.0.0.1:8899 in this PoC run.
  const endpoint = 'http://127.0.0.1:8899';
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getBlock',
      params: [
        slot,
        {
          encoding: 'json',
          transactionDetails: 'none',
          rewards: false,
          maxSupportedTransactionVersion: 0,
        },
      ],
    }),
  });
  const json = (await res.json()) as {
    result?: { blockTime?: number | null } | null;
  };
  return json.result?.blockTime ?? null;
}

test('C1: the minted index matches the slot-hash minus timestamp formula', async (t) => {
  const umi = await createUmi();
  const collection = (await createCollection(umi)).publicKey;
  const configLines = Array.from({ length: 10 }, (_, i) => ({
    name: `Item ${i}`,
    uri: `https://example.com/item-${i}.json`,
  }));
  const candyMachineSigner = await createV2(umi, {
    collection,
    configLines,
  });
  const candyMachine = candyMachineSigner.publicKey;

  // Pre-mint prediction from the currently most recent slot hash + clock.
  const slotHashesBefore = await umi.rpc.getAccount(SLOT_HASHES_SYSVAR);
  assertAccountExists(slotHashesBefore);
  const entriesBefore = parseSlotHashes(slotHashesBefore.data);
  const latestSlotBefore = Math.max(...entriesBefore.keys());
  const latestHashBefore = entriesBefore.get(latestSlotBefore) as Uint8Array;
  const tsBefore = await getClockTimestamp(umi);
  const predictedBefore = predictRemainder(latestHashBefore, tsBefore, 10);
  t.log(
    `pre-mint prediction: slot=${latestSlotBefore} ts=${tsBefore} predicted index=${predictedBefore}`
  );

  const { mint, signature } = await mintOnce(umi, candyMachine, collection);
  const asset = await fetchAssetV1(umi, mint.publicKey);
  const actualIndex = Number(asset.name.replace('Item ', ''));
  t.log(`minted name=${asset.name} (config-line index ${actualIndex})`);

  // Post-hoc exact check with the EXECUTION-time inputs.
  const tx = await umi.rpc.getTransaction(signature);
  t.truthy(tx);
  const execSlot = tx!.slot;
  const slotHashesAfter = await umi.rpc.getAccount(SLOT_HASHES_SYSVAR);
  assertAccountExists(slotHashesAfter);
  const entriesAfter = parseSlotHashes(slotHashesAfter.data);
  const execHash = entriesAfter.get(execSlot - 1);
  t.truthy(execHash, `SlotHashes should still contain slot ${execSlot - 1}`);
  const blockTime = await getBlockTime(execSlot);
  const tsAfter = await getClockTimestamp(umi);
  t.log(`execution slot=${execSlot} blockTime=${blockTime} clockNow=${tsAfter}`);

  const candidates = new Set<number>();
  if (blockTime !== null) {
    candidates.add(blockTime);
    candidates.add(blockTime - 1);
    candidates.add(blockTime + 1);
  }
  candidates.add(tsAfter);
  candidates.add(tsAfter - 1);
  let matched: number | null = null;
  for (const ts of candidates) {
    if (predictRemainder(execHash as Uint8Array, ts, 10) === actualIndex) {
      matched = ts;
      break;
    }
  }
  t.log(
    `formula check: pre-mint predicted=${predictedBefore} actual=${actualIndex} ` +
      `execution-time timestamp that reproduces it=${matched}`
  );
  t.not(
    matched,
    null,
    'the slot-hash minus timestamp formula must reproduce the minted index'
  );
});
