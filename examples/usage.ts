/**
 * @periodic/vanadium — Usage Examples
 *
 * Run with: npx tsx examples/usage.ts
 */

import {
  createIdempotency,
  createLock,
  createMemoryAdapter,
  createCircuitBreaker,
  VanadiumError,
  isVanadiumError,
} from '../src/index.js';

const adapter = createMemoryAdapter({ maxKeys: 50_000 });

// ─── Example 1: Basic Payment Idempotency ─────────────────────────────────────

async function example1_basicIdempotency(): Promise<void> {
  const idempotency = createIdempotency({ adapter, ttlMs: 86_400_000 }); // 24h

  async function chargeCard(orderId: string): Promise<{ transactionId: string; amount: number }> {
    // Simulate API call
    return { transactionId: `txn_${orderId}_${Date.now()}`, amount: 100 };
  }

  console.log('\n=== Example 1: Payment Idempotency ===');

  // First call — executes
  const result1 = await idempotency.execute('payment:order_123', () => chargeCard('order_123'));
  console.log('First call result:', result1);

  // Second call — returns cached result (no double charge)
  const result2 = await idempotency.execute('payment:order_123', () => chargeCard('order_123'));
  console.log('Second call result (cached):', result2);

  console.log('Same result?', result1.transactionId === result2.transactionId);
  console.log('Metrics:', idempotency.getMetrics());
}

// ─── Example 2: Payload Hash Protection ───────────────────────────────────────

async function example2_payloadHash(): Promise<void> {
  const idempotency = createIdempotency({
    adapter: createMemoryAdapter(),
    ttlMs: 60_000,
    hashPayload: true,
  });

  console.log('\n=== Example 2: Payload Hash Protection ===');

  const payload = { amount: 100, currency: 'USD', recipient: 'acct_123' };

  // First call with payload
  await idempotency.execute('transfer:abc', async () => 'transferred', payload);
  console.log('Transfer executed with payload hash verified.');

  // Same call, same payload — OK
  const result = await idempotency.execute('transfer:abc', async () => 'transferred', payload);
  console.log('Duplicate call with same payload — returned cached:', result);

  // Different payload — error
  try {
    await idempotency.execute('transfer:abc', async () => 'bad', { amount: 999, currency: 'USD', recipient: 'fraud' });
  } catch (err) {
    if (isVanadiumError(err)) {
      console.log(`Caught expected ${err.type}: ${err.message}`);
    }
  }
}

// ─── Example 3: Webhook Deduplication ─────────────────────────────────────────

async function example3_webhookDeduplication(): Promise<void> {
  const idempotency = createIdempotency({
    adapter: createMemoryAdapter(),
    ttlMs: 24 * 60 * 60 * 1000,
  });

  console.log('\n=== Example 3: Webhook Deduplication ===');

  async function handleWebhook(eventId: string, body: unknown): Promise<string> {
    return idempotency.execute(`webhook:${eventId}`, async () => {
      // Process webhook — only runs once per eventId
      console.log(`  Processing webhook ${eventId}:`, body);
      return `processed:${eventId}`;
    });
  }

  // Simulate Stripe sending the same webhook 3 times
  const eventId = 'evt_1234567890';
  const body = { type: 'payment_intent.succeeded', amount: 1000 };

  await handleWebhook(eventId, body);
  await handleWebhook(eventId, body); // idempotent
  await handleWebhook(eventId, body); // idempotent
  console.log('Webhook processed exactly once. ✓');
}

// ─── Example 4: Distributed Lock ──────────────────────────────────────────────

async function example4_distributedLock(): Promise<void> {
  const lock = createLock({
    adapter: createMemoryAdapter(),
    ttlMs: 10_000,
    maxWaitMs: 5_000,
    retryIntervalMs: 50,
  });

  console.log('\n=== Example 4: Distributed Lock ===');

  async function updateInventory(productId: string): Promise<void> {
    await lock.acquire(`inventory:${productId}`, async () => {
      console.log(`  Updating inventory for ${productId}...`);
      await new Promise((r) => setTimeout(r, 50)); // simulate DB write
      console.log(`  Inventory updated for ${productId}. ✓`);
    });
  }

  // Concurrent inventory updates — only one at a time
  await Promise.all([
    updateInventory('prod_001'),
    updateInventory('prod_001'),
    updateInventory('prod_001'),
  ]);

  console.log('Lock metrics:', lock.getMetrics());
}

// ─── Example 5: Lock Timeout Handling ────────────────────────────────────────

async function example5_lockTimeout(): Promise<void> {
  const shortAdapter = createMemoryAdapter();
  const lock = createLock({
    adapter: shortAdapter,
    ttlMs: 60_000,
    maxWaitMs: 200,
    retryIntervalMs: 50,
  });

  console.log('\n=== Example 5: Lock Timeout ===');

  // Simulate a held lock
  await shortAdapter.set('resource', {
    key: 'resource',
    status: 'IN_PROGRESS',
    ownerToken: 'other-node',
    attempts: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
  }, 60_000);

  try {
    await lock.acquire('resource', async () => 'should not run');
  } catch (err) {
    if (isVanadiumError(err) && err.type === 'LOCK_TIMEOUT') {
      console.log(`Lock timed out after 200ms — as expected. ✓`);
    }
  }
}

// ─── Example 6: Circuit Breaker ───────────────────────────────────────────────

async function example6_circuitBreaker(): Promise<void> {
  console.log('\n=== Example 6: Circuit Breaker ===');

  const memAdapter = createMemoryAdapter();
  const protectedAdapter = createCircuitBreaker(memAdapter, {
    failureThreshold: 5,
    resetTimeoutMs: 30_000,
  });

  const idempotency = createIdempotency({
    adapter: protectedAdapter,
    ttlMs: 60_000,
  });

  const result = await idempotency.execute('safe:op', async () => 'success');
  console.log('Result with circuit breaker:', result);
  console.log('Circuit breaker state:', protectedAdapter.getState());
}

// ─── Example 7: Failure Caching ───────────────────────────────────────────────

async function example7_failureCaching(): Promise<void> {
  console.log('\n=== Example 7: Failure Caching ===');

  const idempotency = createIdempotency({
    adapter: createMemoryAdapter(),
    ttlMs: 60_000,
    cacheFailures: true,
  });

  let callCount = 0;

  // First call — fails
  try {
    await idempotency.execute('idempotent:fail', async () => {
      callCount++;
      throw new Error('Downstream service unavailable');
    });
  } catch (err) {
    console.log('First call failed (expected):', (err as Error).message);
  }

  // Second call — returns cached failure immediately
  try {
    await idempotency.execute('idempotent:fail', async () => {
      callCount++; // Should NOT increment
      return 'success';
    });
  } catch (err) {
    if (isVanadiumError(err)) {
      console.log(`Second call returned cached failure (type: ${err.type}). ✓`);
    }
  }

  console.log(`Downstream called ${callCount} time(s) — expected 1.`);
}

// ─── Run all examples ────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log('╔══════════════════════════════════════════╗');
  console.log('║     @periodic/vanadium — Examples        ║');
  console.log('╚══════════════════════════════════════════╝');

  await example1_basicIdempotency();
  await example2_payloadHash();
  await example3_webhookDeduplication();
  await example4_distributedLock();
  await example5_lockTimeout();
  await example6_circuitBreaker();
  await example7_failureCaching();

  console.log('\n✓ All examples completed successfully.');
}

main().catch((err) => {
  console.error('Example failed:', err);
  process.exit(1);
});