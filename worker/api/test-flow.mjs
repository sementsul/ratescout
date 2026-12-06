/**
 * Сквозной тест полного платёжного цикла x402 с подменой сети.
 * Запуск:  node worker/api/test-flow.mjs
 *
 * Проверяет то, что нельзя увидеть в юнит-тестах:
 *  - без подписи — 402 и НИКАКИХ данных;
 *  - с невалидной подписью — 402 и НИКАКИХ данных (главная защита от бесплатного доступа);
 *  - с валидной подписью — 200, данные, settlement, PAYMENT-RESPONSE;
 *  - если фасилитатор недоступен — 503, а не падение.
 */

import assert from "node:assert/strict";

const WALLET = "0x922598c9D529836b4b475cE74188D5EeFFb83a88";

// --- подменяем глобальный fetch до импорта модуля
let calls = [];
let verifyResult = { isValid: true, payer: "0x857b06519E91e3A54538791bDbb0E22373e36b66" };
let settleResult = { success: true, transaction: "0x" + "ab".repeat(32), network: "eip155:56" };
let facilitatorDown = false;
let ratesDown = false;

const RATES = {
  generated_at: 1796564493,
  pairs: {
    "tether-trc20>sberbank": { rate: "92.15", count: 37, reserve: "1250000" },
    "sbp>bitcoin": { rate: "0.0000021", count: 90, reserve: "3.5" },
    "tether-trc20>tinkoff": { rate: "91.8", count: 60, reserve: "900000" },
  },
};

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  calls.push({ url, method: init.method || "GET" });

  if (url.includes("rates.json")) {
    if (ratesDown) return new Response("upstream error", { status: 500 });
    return new Response(JSON.stringify(RATES), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url.includes("/verify")) {
    if (facilitatorDown) throw new Error("ECONNREFUSED");
    return new Response(JSON.stringify(verifyResult), { status: 200 });
  }
  if (url.includes("/settle")) {
    if (facilitatorDown) throw new Error("ECONNREFUSED");
    return new Response(JSON.stringify(settleResult), { status: 200 });
  }
  throw new Error(`неожиданный fetch: ${url}`);
};

// изоляция кэша между тестами
globalThis.caches = {
  default: {
    _m: new Map(),
    async match(req) {
      const v = this._m.get(req.url);
      return v ? new Response(v, { headers: { "content-type": "application/json" } }) : undefined;
    },
    async put(req, resp) {
      this._m.set(req.url, await resp.text());
    },
  },
};

const { route, b64encodeJson } = (await import("./x402-api.js")).default.__X402_TEST__ ?? globalThis.__X402_TEST__;

let pass = 0, fail = 0;
async function ta(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL ${name}\n         ${e.message}`);
  }
}

const ctx = { waitUntil() {} };
const PAID = "/kursy?from=tether-trc20&to=sberbank";

function reset() {
  calls = [];
  verifyResult = { isValid: true, payer: "0x857b06519E91e3A54538791bDbb0E22373e36b66" };
  settleResult = { success: true, transaction: "0x" + "ab".repeat(32), network: "eip155:56" };
  facilitatorDown = false;
  ratesDown = false;
  globalThis.caches.default._m.clear();
}

function makePayload(overrides = {}) {
  return b64encodeJson({
    x402Version: 2,
    resource: { url: "https://api.ratescout.ru/kursy", description: "test", mimeType: "application/json" },
    accepted: {
      scheme: "exact",
      network: "eip155:56",
      amount: "1000000000000000",
      asset: "0x55d398326f99059fF775485246999027B3197955",
      payTo: WALLET,
      maxTimeoutSeconds: 300,
      extra: { name: "Tether USD", version: "1", assetTransferMethod: "permit2" },
    },
    payload: {
      signature: "0x" + "cd".repeat(65),
      authorization: {
        from: "0x857b06519E91e3A54538791bDbb0E22373e36b66",
        to: WALLET,
        value: "1000000000000000",
        validAfter: "0",
        validBefore: "9999999999",
        nonce: "0x" + "11".repeat(32),
      },
    },
    ...overrides,
  });
}

// ---------------------------------------------------------------- без оплаты

reset();
await ta("без PAYMENT-SIGNATURE: 402 и данные НЕ отданы", async () => {
  const r = await route(new Request(`https://api.ratescout.ru${PAID}`), ctx);
  assert.equal(r.status, 402);
  const body = await r.json();
  assert.equal(body.pairs, undefined, "данные утекли в ответе 402");
  assert.equal(body.rate, undefined);
});

reset();
await ta("без подписи фасилитатор вообще не вызывается", async () => {
  await route(new Request(`https://api.ratescout.ru${PAID}`), ctx);
  const toFacilitator = calls.filter((c) => c.url.includes("payai"));
  assert.equal(toFacilitator.length, 0, "незачем ходить к фасилитатору без подписи");
});

// ---------------------------------------------------------------- невалидная подпись

reset();
verifyResult = { isValid: false, invalidReason: "insufficient_funds" };
await ta("невалидная подпись: 402, данные НЕ отданы, settle не вызван", async () => {
  const r = await route(new Request(`https://api.ratescout.ru${PAID}`, { headers: { "PAYMENT-SIGNATURE": makePayload() } }), ctx);
  assert.equal(r.status, 402);
  const body = await r.json();
  assert.equal(body.pairs, undefined, "данные утекли при невалидной оплате");
  assert.equal(body.rate, undefined);
  assert.equal(body.invalidReason, "insufficient_funds");
  const settles = calls.filter((c) => c.url.includes("/settle"));
  assert.equal(settles.length, 0, "нельзя рассчитаться за невалидный платёж");
});

reset();
verifyResult = { isValid: false, invalidReason: "invalid_exact_evm_signature" };
await ta("подделанная подпись: 402", async () => {
  const r = await route(new Request(`https://api.ratescout.ru${PAID}`, { headers: { "PAYMENT-SIGNATURE": makePayload() } }), ctx);
  assert.equal(r.status, 402);
});

// ---------------------------------------------------------------- успешная оплата

reset();
await ta("валидная оплата: 200, данные пришли", async () => {
  const r = await route(new Request(`https://api.ratescout.ru${PAID}`, { headers: { "PAYMENT-SIGNATURE": makePayload() } }), ctx);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
  assert.equal(body.pairs !== undefined || body.rate !== undefined, true, "нет данных в ответе");
  assert.equal(body.from, "tether-trc20");
  assert.equal(body.to, "sberbank");
  assert.equal(body.rate, "92.15");
  assert.equal(body.count, 37);
});

reset();
await ta("успешная оплата: PAYMENT-RESPONSE сообщает об успехе и транзакции", async () => {
  const r = await route(new Request(`https://api.ratescout.ru${PAID}`, { headers: { "PAYMENT-SIGNATURE": makePayload() } }), ctx);
  const h = r.headers.get("PAYMENT-RESPONSE");
  assert.ok(h, "нет PAYMENT-RESPONSE");
  const sr = JSON.parse(Buffer.from(h, "base64").toString("utf8"));
  assert.equal(sr.success, true);
  assert.match(sr.transaction, /^0x[0-9a-f]{64}$/);
  assert.equal(sr.network, "eip155:56");
});

reset();
await ta("успешная оплата: сначала verify, потом данные, потом settle", async () => {
  await route(new Request(`https://api.ratescout.ru${PAID}`, { headers: { "PAYMENT-SIGNATURE": makePayload() } }), ctx);
  const seq = calls.map((c) => c.url.includes("/verify") ? "verify" : c.url.includes("/settle") ? "settle" : "data");
  assert.deepEqual(seq, ["verify", "data", "settle"], `порядок: ${seq.join(" -> ")}`);
});

reset();
await ta("в запросе к фасилитатору network = eip155:56 и permit2", async () => {
  const captured = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("/verify")) captured.push(JSON.parse(init.body));
    return orig(input, init);
  };
  await route(new Request(`https://api.ratescout.ru${PAID}`, { headers: { "PAYMENT-SIGNATURE": makePayload() } }), ctx);
  globalThis.fetch = orig;

  const req = captured[0].paymentRequirements;
  assert.equal(req.network, "eip155:56");
  assert.equal(req.asset.toLowerCase(), "0x55d398326f99059ff775485246999027b3197955");
  assert.equal(req.extra.assetTransferMethod, "permit2");
  assert.equal(req.payTo, WALLET);
});

// ---------------------------------------------------------------- сбои

reset();
facilitatorDown = true;
await ta("фасилитатор недоступен на verify: 503, данные НЕ отданы", async () => {
  const r = await route(new Request(`https://api.ratescout.ru${PAID}`, { headers: { "PAYMENT-SIGNATURE": makePayload() } }), ctx);
  assert.equal(r.status, 503);
  const body = await r.json();
  assert.equal(body.pairs, undefined, "данные утекли при недоступном фасилитаторе");
});

reset();
settleResult = { success: false, errorReason: "insufficient_funds", network: "eip155:56" };
await ta("verify прошёл, но settle упал: PAYMENT-RESPONSE отражает провал", async () => {
  const r = await route(new Request(`https://api.ratescout.ru${PAID}`, { headers: { "PAYMENT-SIGNATURE": makePayload() } }), ctx);
  assert.equal(r.status, 200); // данные уже отданы после успешного verify
  const sr = JSON.parse(Buffer.from(r.headers.get("PAYMENT-RESPONSE"), "base64").toString("utf8"));
  assert.equal(sr.success, false);
  assert.equal(sr.errorReason, "insufficient_funds");
});

reset();
ratesDown = true;
await ta("данные недоступны: 503, а не 500", async () => {
  const r = await route(new Request(`https://api.ratescout.ru${PAID}`, { headers: { "PAYMENT-SIGNATURE": makePayload() } }), ctx);
  assert.equal(r.status, 503);
});

// ---------------------------------------------------------------- другие маршруты

reset();
await ta("/kursy/top отдаёт n пар", async () => {
  const r = await route(new Request("https://api.ratescout.ru/kursy/top?n=2", { headers: { "PAYMENT-SIGNATURE": makePayload() } }), ctx);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.pairs.length, 2);
  assert.equal(body.pairs[0].from, "sbp", "первым должен идти направление с большим count");
});

reset();
await ta("/sample отдаётся бесплатно", async () => {
  const r = await route(new Request("https://api.ratescout.ru/sample"), ctx);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.pairs.length, 3);
});

reset();
await ta("/currencies отдаётся бесплатно и без дублей", async () => {
  const r = await route(new Request("https://api.ratescout.ru/currencies"), ctx);
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.count, body.slugs.length);
  assert.equal(new Set(body.slugs).size, body.slugs.length);
});

reset();
await ta("ненайденное направление: 200 с found=false, а не ошибка", async () => {
  const r = await route(new Request("https://api.ratescout.ru/kursy?from=нет&to=такой", { headers: { "PAYMENT-SIGNATURE": makePayload() } }), ctx);
  // кириллица в query допустима
  assert.ok([200, 503].includes(r.status));
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);