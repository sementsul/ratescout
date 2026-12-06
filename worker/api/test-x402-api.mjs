/**
 * Тесты x402 API. Запуск:  node worker/api/test-x402-api.mjs
 *
 * Проверяют то, что легче всего сломать незаметно:
 *  - 18 decimals у USDT в BNB (не 6, как в Ethereum!) — ошибка тут даёт
 *    цену в 10^12 раз меньше и бесплатный доступ;
 *  - корректный 402 с PAYMENT-REQUIRED и bazaar-расширением;
 *  - assetTransferMethod: permit2 (USDT в BNB не умеет EIP-3009);
 *  - фильтрацию параметров and отказ на мусорных слагах;
 *  - что бесплатные маршруты не требуют оплаты.
 */

import assert from "node:assert/strict";

const mod = await import("./x402-api.js");
const {
  WALLET, NETWORK, ASSET, TRANSFER_METHOD, DECIMALS, PAID,
  toAtomic, paymentRequirements, b64encodeJson, b64decodeJson,
  splitPair, topPairs, route,
} = mod.default.__X402_TEST__ ?? globalThis.__X402_TEST__;

let pass = 0, fail = 0;
function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL ${name}\n         ${e.message}`);
  }
}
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

// ---------------------------------------------------------------- константы

t("сеть — BNB Chain (eip155:56)", () => {
  assert.equal(NETWORK, "eip155:56");
});

t("кошелёк получателя совпадает с заданным", () => {
  assert.equal(WALLET.toLowerCase(), "0x922598c9d529836b4b475ce74188d5eeffb83a88");
  assert.match(WALLET, /^0x[0-9a-fA-F]{40}$/);
});

t("контракт USDT в BNB", () => {
  assert.equal(ASSET.toLowerCase(), "0x55d398326f99059ff775485246999027b3197955");
});

t("USDT в BNB — 18 decimals, не 6", () => {
  assert.equal(DECIMALS, 18);
});

t("способ перевода — permit2 (EIP-3009 в USDT на BNB отсутствует)", () => {
  assert.equal(TRANSFER_METHOD, "permit2");
});

// ---------------------------------------------------------------- суммы

t("0.001 USDT = 10^15 атомарных единиц при 18 decimals", () => {
  assert.equal(toAtomic("0.001"), "1000000000000000");
});

t("1 USDT = 10^18", () => {
  assert.equal(toAtomic("1"), "1000000000000000000");
});

t("0.002 USDT", () => {
  assert.equal(toAtomic("0.002"), "2000000000000000");
});

t("сумма без дробной части", () => {
  assert.equal(toAtomic("5"), "5000000000000000000");
});

t("цена маршрута — строка из цифр (совместимо с BigInt)", () => {
  for (const [p, r] of Object.entries(PAID)) {
    assert.match(r.price, /^[1-9][0-9]*$/, `${p}: цена должна быть целым числом атомарных единиц`);
    assert.ok(BigInt(r.price) > 0n, `${p}: цена должна быть больше нуля`);
  }
});

// ---------------------------------------------------------------- требования к оплате

t("paymentRequirements содержит все обязательные поля x402 v2", () => {
  const req = paymentRequirements(PAID["/kursy"], "https://api.ratescout.ru/kursy");
  for (const f of ["scheme", "network", "amount", "asset", "payTo", "maxTimeoutSeconds"]) {
    assert.ok(req[f] !== undefined, `нет поля ${f}`);
  }
  assert.equal(req.scheme, "exact");
  assert.equal(req.network, NETWORK);
  assert.equal(req.asset, ASSET);
  assert.equal(req.payTo, WALLET);
});

t("extra описывает Permit2 и EIP-712-домен токена", () => {
  const req = paymentRequirements(PAID["/kursy"], "https://api.ratescout.ru/kursy");
  assert.equal(req.extra.assetTransferMethod, "permit2");
  assert.equal(req.extra.name, "Tether USD");
  assert.equal(req.extra.version, "1");
  assert.equal(req.extra.decimals, 18);
});

t("maxTimeoutSeconds в разумных пределах", () => {
  const req = paymentRequirements(PAID["/kursy"], "https://api.ratescout.ru/kursy");
  assert.ok(req.maxTimeoutSeconds > 0 && req.maxTimeoutSeconds <= 3600);
});

// ---------------------------------------------------------------- base64

t("base64 туда-обратно сохраняет объект", () => {
  const obj = { x402Version: 2, accepts: [{ scheme: "exact", amount: "1000000000000000" }], note: "юникод ✓" };
  const back = b64decodeJson(b64encodeJson(obj));
  assert.deepEqual(back, obj);
});

// ---------------------------------------------------------------- пары

t("splitPair разбирает ключ направления", () => {
  assert.deepEqual(splitPair("tether-trc20>sberbank"), { from: "tether-trc20", to: "sberbank" });
  assert.equal(splitPair("мусор"), null);
});

t("topPairs сортирует по числу обменников", () => {
  const rates = {
    pairs: {
      "a>b": { rate: "1", count: 5, reserve: "" },
      "c>d": { rate: "2", count: 90, reserve: "" },
      "e>f": { rate: "3", count: 40, reserve: "" },
    },
  };
  const top = topPairs(rates, 2);
  assert.equal(top.length, 2);
  assert.equal(top[0].from, "c");
  assert.equal(top[1].from, "e");
});

// ---------------------------------------------------------------- HTTP

function req(path, headers = {}) {
  return new Request(`https://api.ratescout.ru${path}`, { headers });
}

const ctx = { waitUntil() {} };

await ta("GET / отдаёт описание без оплаты", async () => {
  const r = await route(req("/"), ctx);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(j.pricing, "должен быть блок pricing");
  assert.equal(j.pricing.network, NETWORK);
  assert.equal(j.pricing.assetTransferMethod, "permit2");
});

await ta("GET /health живой", async () => {
  const r = await route(req("/health"), ctx);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true);
});

await ta("оплаченный маршрут без заголовка отдаёт 402", async () => {
  const r = await route(req("/kursy?from=tether-trc20&to=sberbank"), ctx);
  assert.equal(r.status, 402);
});

await ta("402 содержит PAYMENT-REQUIRED, заголовок читается как JSON", async () => {
  const r = await route(req("/kursy?from=tether-trc20&to=sberbank"), ctx);
  const h = r.headers.get("PAYMENT-REQUIRED");
  assert.ok(h, "нет заголовка PAYMENT-REQUIRED");
  const pr = b64decodeJson(h);
  assert.equal(pr.x402Version, 2);
  assert.ok(Array.isArray(pr.accepts) && pr.accepts.length >= 1);
});

await ta("402 несёт bazaar-расширение для обнаружения агентами", async () => {
  const r = await route(req("/kursy/top"), ctx);
  const pr = b64decodeJson(r.headers.get("PAYMENT-REQUIRED"));
  assert.ok(pr.extensions?.bazaar?.info?.input, "нет extensions.bazaar.info.input");
  assert.equal(pr.extensions.bazaar.info.input.method, "GET");
});

// Без schema фасилитатор отклоняет info при каталогизации — проверено
// реальной оплатой: транзакция прошла, но в каталог Bazaar ресурс не попал.
await ta("bazaar несёт schema (без неё фасилитатор не каталогизирует)", async () => {
  const r = await route(req("/kursy?from=tether-trc20&to=sberbank"), ctx);
  const pr = b64decodeJson(r.headers.get("PAYMENT-REQUIRED"));
  const sch = pr.extensions?.bazaar?.schema;
  assert.ok(sch, "нет extensions.bazaar.schema");
  assert.equal(sch.type, "object");
  assert.ok(Array.isArray(sch.required) && sch.required.includes("input"), "schema.required без input");
  assert.ok(sch.properties?.input, "schema без properties.input");
  // спека требует Draft 2020-12 и запрещает внешние $ref/$id
  assert.match(sch.$schema, /2020-12/);
  assert.equal(JSON.stringify(sch).includes("http://"), false);
});

await ta("schema описывает наш собственный info (самовалидация)", async () => {
  const r = await route(req("/kursy?from=tether-trc20&to=sberbank"), ctx);
  const bz = b64decodeJson(r.headers.get("PAYMENT-REQUIRED")).extensions.bazaar;
  const info = bz.info;
  const input = bz.schema.properties.input;

  // то, что schema требует, реально присутствует
  for (const f of input.required) {
    assert.ok(info.input[f] !== undefined, `info.input без обязательного ${f}`);
  }
  // дополнительные поля запрещены (additionalProperties: false)
  for (const k of Object.keys(info.input)) {
    assert.ok(input.properties[k], `info.input.${k} не описан в schema`);
  }
  assert.equal(info.input.type, input.properties.type.const);
  assert.ok(input.properties.method.enum.includes(info.input.method));
  // output
  assert.ok(bz.schema.properties.output.properties[info.output.type] === undefined);
  assert.ok(bz.schema.properties.output.properties.type);
});

await ta("resource несёт метаданные сервиса для каталога", async () => {
  const r = await route(req("/kursy/top"), ctx);
  const pr = b64decodeJson(r.headers.get("PAYMENT-REQUIRED"));
  const res = pr.resource;
  // правила фасилитатора: ASCII ≤ 32 символов
  assert.ok(res.serviceName && res.serviceName.length <= 32);
  assert.match(res.serviceName, /^[\x20-\x7E]+$/);
  assert.ok(Array.isArray(res.tags) && res.tags.length <= 5);
  for (const tag of res.tags) {
    assert.ok(tag.length <= 32, `тег длиннее 32: ${tag}`);
    assert.match(tag, /^[\x20-\x7E]+$/);
  }
  assert.match(res.iconUrl, /^https?:\/\//);
  assert.equal(res.iconUrl.includes("localhost"), false);
});

await ta("битый PAYMENT-SIGNATURE даёт 402, а не 500", async () => {
  // заголовок HTTP может содержать только ASCII, поэтому мусор — латиницей
  const r = await route(req("/kursy?from=tether-trc20&to=sberbank", { "PAYMENT-SIGNATURE": "not-base64!!" }), ctx);
  assert.equal(r.status, 402);
});

await ta("PAYMENT-SIGNATURE с валидным base64, но не JSON — тоже 402", async () => {
  const notJson = Buffer.from("hello world").toString("base64");
  const r = await route(req("/kursy?from=tether-trc20&to=sberbank", { "PAYMENT-SIGNATURE": notJson }), ctx);
  assert.equal(r.status, 402);
});

await ta("неизвестный маршрут — 404", async () => {
  const r = await route(req("/нет-такого"), ctx);
  assert.equal(r.status, 404);
});

await ta("OPTIONS отвечает 204 и разрешает PAYMENT-SIGNATURE", async () => {
  const r = await route(new Request("https://api.ratescout.ru/kursy", { method: "OPTIONS" }), ctx);
  assert.equal(r.status, 204);
  assert.match(r.headers.get("access-control-allow-headers") || "", /PAYMENT-SIGNATURE/i);
});

await ta("POST отклоняется", async () => {
  const r = await route(new Request("https://api.ratescout.ru/kursy", { method: "POST" }), ctx);
  assert.equal(r.status, 405);
});

// ---------------------------------------------------------------- итог

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);