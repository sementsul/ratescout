/**
 * RateScout x402 API — платный доступ к курсам обменников для ИИ-агентов.
 *
 * Отдельный воркер на api.ratescout.ru. Основной сайт (ratescout.ru) не затрагивается:
 * живые посетители и поисковики продолжают получать бесплатные страницы как раньше.
 *
 * Оплата: USDT (BEP-20) в сети BNB Chain, протокол x402 v2.
 *   сеть   eip155:56
 *   токен  0x55d398326f99059fF775485246999027B3197955 (Tether USD, 18 decimals)
 *   кошелёк 0x922598c9D529836b4b475cE74188D5EeFFb83a88
 *
 * Важно про BNB: USDT в этой сети НЕ реализует EIP-3009 (transferWithAuthorization
 * отсутствует в контракте — проверено eth_call). Поэтому оплата идёт через Permit2,
 * который на BNB развёрнут по каноническому адресу. В extra указываем
 * assetTransferMethod: "permit2", иначе клиент построит подпись, которую сеть отвергнет.
 *
 * Данные: rates.json сайта (54k направлений). Парсим один раз и кладём в Cache API —
 * на Free-плане это единственный способ уложиться в лимит CPU.
 */

const WALLET = "0x922598c9D529836b4b475cE74188D5EeFFb83a88";
const NETWORK = "eip155:56";
const ASSET = "0x55d398326f99059fF775485246999027B3197955";
const ASSET_NAME = "Tether USD";
const ASSET_VERSION = "1";
const TRANSFER_METHOD = "permit2";
const DECIMALS = 18;

const FACILITATOR = "https://facilitator.payai.network";

/**
 * Метаданные сервиса для каталога Bazaar.
 * Ограничения фасилитатора: serviceName и теги — печатный ASCII, ≤ 32 символов;
 * тегов не больше 5. Иконка — абсолютный http(s) URL, не IP и не localhost.
 */
const SERVICE_NAME = "RateScout";
const SERVICE_TAGS = ["exchange-rates", "currency", "crypto", "russia"];
const SERVICE_ICON = "https://ratescout.ru/favicon.svg";

/**
 * Источники курсов, по порядку.
 *
 * Первым идёт origin GitHub Pages: там тот же файл, но нет WAF-челленджей
 * и не тратятся запросы зоны ratescout.ru. Второй — публичный адрес сайта.
 */
const RATES_SOURCES = [
  "https://sementsul.github.io/ratescout/rates.json",
  "https://ratescout.ru/rates.json",
];
const CACHE_TTL = 600; // секунд

/**
 * GitHub Pages и Cloudflare отдают 403 не-браузерным User-Agent
 * (проверено: «RateScout-API/1.0» и curl получают 403, браузерный — 200).
 * Поэтому представляемся браузером; это чтение собственного публичного файла.
 */
const FETCH_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";

const MAX_TIMEOUT = 300;
const ONE = 10n ** BigInt(DECIMALS);

/** Атомарные единицы USDT (18 decimals) из человекочитаемой суммы. */
function toAtomic(usd) {
  const [i, f = ""] = String(usd).split(".");
  const frac = (f + "0".repeat(DECIMALS)).slice(0, DECIMALS);
  return (BigInt(i || "0") * ONE + BigInt(frac || "0")).toString();
}

/** Платные маршруты. Цена за один вызов. */
const PAID = {
  "/kursy": {
    price: toAtomic("0.001"),
    priceUsd: "0.001",
    description: "Актуальный курс обмена одной пары: лучший курс, число обменников и резерв.",
  },
  "/kursy/top": {
    price: toAtomic("0.002"),
    priceUsd: "0.002",
    description: "Топ направлений обмена по популярности с курсами и резервами.",
  },
};

const CURRENCY_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

// ---------------------------------------------------------------- утилиты

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      ...extraHeaders,
    },
  });
}

function b64encodeJson(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64decodeJson(s) {
  const bin = atob(s);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

// ---------------------------------------------------------------- данные

/**
 * Загружает курсы, кэшируя разобранный результат.
 * Ограничиваем карту 20000 самыми популярными направлениями, чтобы память
 * изолята не росла бесконечно.
 */
async function loadRates(ctx) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request("https://api.ratescout.ru/__cache/rates-v1");

  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit.json();
  }

  let raw = null;
  const errors = [];
  for (const src of RATES_SOURCES) {
    try {
      const resp = await fetch(src, {
        cf: { cacheTtl: 300, cacheEverything: true },
        headers: { "user-agent": FETCH_UA, accept: "application/json,*/*" },
      });
      if (!resp.ok) {
        errors.push(`${src}: HTTP ${resp.status}`);
        continue;
      }
      raw = await resp.json();
      if (raw && raw.pairs) break;
      errors.push(`${src}: нет поля pairs`);
      raw = null;
    } catch (e) {
      errors.push(`${src}: ${String(e.message || e)}`);
    }
  }

  if (!raw) throw new Error(`источники недоступны — ${errors.join("; ")}`);

  const pairs = raw.pairs || {};
  const entries = Object.entries(pairs)
    .filter(([, v]) => v && v.rate != null)
    .sort((a, b) => (Number(b[1].count) || 0) - (Number(a[1].count) || 0))
    .slice(0, 20000);

  const map = {};
  for (const [k, v] of entries) {
    map[k] = { rate: String(v.rate), count: Number(v.count) || 0, reserve: String(v.reserve ?? "") };
  }

  const out = { generatedAt: Number(raw.generated_at) || 0, pairs: map };

  if (cache) {
    const put = cache.put(
      key,
      new Response(JSON.stringify(out), {
        headers: { "content-type": "application/json", "cache-control": `max-age=${CACHE_TTL}` },
      }),
    );
    if (ctx && ctx.waitUntil) ctx.waitUntil(put);
  }
  return out;
}

function splitPair(key) {
  const i = key.indexOf(">");
  return i < 0 ? null : { from: key.slice(0, i), to: key.slice(i + 1) };
}

function topPairs(rates, n) {
  return Object.entries(rates.pairs)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, n)
    .map(([k, v]) => {
      const p = splitPair(k) || { from: "", to: "" };
      return { from: p.from, to: p.to, ...v };
    });
}

// ---------------------------------------------------------------- x402

function resourceInfo(url, description) {
  return {
    url,
    description,
    mimeType: "application/json",
    // Метаданные сервиса: фасилитатор переносит их в каталог Bazaar.
    serviceName: SERVICE_NAME,
    tags: SERVICE_TAGS,
    iconUrl: SERVICE_ICON,
  };
}

/**
 * JSON Schema для extensions.bazaar.info.
 * Спека bazaar требует её обязательно: фасилитатор валидирует info по этой
 * схеме и без неё ресурс в каталог НЕ попадает. `$ref`/`$id` разрешены
 * только как локальные указатели — внешние запрещены.
 */
function bazaarSchema() {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      input: {
        type: "object",
        properties: {
          type: { type: "string", const: "http" },
          method: { type: "string", enum: ["GET", "HEAD", "DELETE"] },
          queryParams: { type: "object", additionalProperties: { type: "string" } },
          headers: { type: "object", additionalProperties: { type: "string" } },
        },
        required: ["type", "method"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          type: { type: "string" },
          example: { type: "object" },
        },
        required: ["type"],
      },
    },
    required: ["input"],
  };
}

function paymentRequirements(route, url) {
  return {
    scheme: "exact",
    network: NETWORK,
    amount: route.price,
    asset: ASSET,
    payTo: WALLET,
    maxTimeoutSeconds: MAX_TIMEOUT,
    extra: {
      name: ASSET_NAME,
      version: ASSET_VERSION,
      assetTransferMethod: TRANSFER_METHOD,
      decimals: DECIMALS,
    },
  };
}

/** Объект PaymentRequired (x402 v2) + расширение Bazaar для обнаружения агентами. */
function buildPaymentRequired(route, url, pathname, queryExample) {
  return {
    x402Version: 2,
    error: "PAYMENT-SIGNATURE header is required",
    resource: resourceInfo(url, route.description),
    accepts: [paymentRequirements(route, url)],
    extensions: {
      bazaar: {
        info: {
          input: { type: "http", method: "GET", queryParams: queryExample },
          output: {
            type: "json",
            example: { from: "tether-trc20", to: "sberbank", rate: "92.15", count: 37, reserve: "1250000" },
          },
        },
        // Обязательно: без schema фасилитатор отклоняет info при каталогизации.
        schema: bazaarSchema(),
      },
    },
  };
}

async function facilitatorPost(path, payload) {
  const r = await fetch(`${FACILITATOR}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await r.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 400) };
  }
  return { status: r.status, body };
}

/**
 * Полный цикл оплаты: разобрать PAYMENT-SIGNATURE, проверить, отдать данные,
 * затем рассчитаться. Если проверка не прошла — 402 без выдачи данных.
 */
async function handlePaid(request, route, pathname, url, ctx) {
  const sigHeader = request.headers.get("PAYMENT-SIGNATURE") || request.headers.get("X-PAYMENT");
  const req = paymentRequirements(route, url);
  const queryExample = Object.fromEntries(url.searchParams);

  if (!sigHeader) {
    const pr = buildPaymentRequired(route, url, pathname, queryExample);
    return json(pr, 402, { "PAYMENT-REQUIRED": b64encodeJson(pr) });
  }

  let paymentPayload;
  try {
    paymentPayload = b64decodeJson(sigHeader);
  } catch {
    const pr = buildPaymentRequired(route, url, pathname, queryExample);
    return json({ ...pr, error: "PAYMENT-SIGNATURE is not valid base64 JSON" }, 402, {
      "PAYMENT-REQUIRED": b64encodeJson(pr),
    });
  }

  const verifyBody = { x402Version: 2, paymentPayload, paymentRequirements: req };

  let verify;
  try {
    verify = await facilitatorPost("/verify", verifyBody);
  } catch (e) {
    return json({ error: "facilitator_unreachable", detail: String(e.message || e), network: NETWORK }, 503);
  }

  if (!verify.body || verify.body.isValid !== true) {
    const pr = buildPaymentRequired(route, url, pathname, queryExample);
    return json(
      {
        ...pr,
        error: "payment_invalid",
        invalidReason: verify.body?.invalidReason || `facilitator HTTP ${verify.status}`,
        invalidMessage: verify.body?.invalidMessage || null,
      },
      402,
      { "PAYMENT-REQUIRED": b64encodeJson(pr) },
    );
  }

  // Проверка пройдена — отдаём данные.
  let payload;
  try {
    payload = await buildPayload(pathname, url, ctx);
  } catch (e) {
    return json({ error: "data_unavailable", detail: String(e.message || e) }, 503);
  }

  // Расчёт. Если не удался — данные уже отданы, но фиксируем это в заголовке.
  let settle = { body: { success: false, errorReason: "settle_failed" } };
  try {
    settle = await facilitatorPost("/settle", verifyBody);
  } catch (e) {
    settle = { body: { success: false, errorReason: "facilitator_unreachable", errorMessage: String(e.message || e) } };
  }

  const settleBody = settle.body || {};
  const responseHeaders = {
    "PAYMENT-RESPONSE": b64encodeJson({
      success: settleBody.success === true,
      transaction: settleBody.transaction || "",
      network: NETWORK,
      payer: verify.body.payer || settleBody.payer || "",
      ...(settleBody.errorReason ? { errorReason: settleBody.errorReason } : {}),
    }),
  };

  return json(
    {
      ok: true,
      paid: { amount: route.price, amountUsd: route.priceUsd, asset: "USDT", network: NETWORK },
      payer: verify.body.payer || "",
      ...payload,
    },
    200,
    responseHeaders,
  );
}

// ---------------------------------------------------------------- данные по маршрутам

async function buildPayload(pathname, url, ctx) {
  const rates = await loadRates(ctx);

  if (pathname === "/kursy/top") {
    const n = Math.min(Math.max(parseInt(url.searchParams.get("n") || "20", 10) || 20, 1), 200);
    return { generatedAt: rates.generatedAt, count: n, pairs: topPairs(rates, n) };
  }

  // /kursy?from=&to=
  const from = (url.searchParams.get("from") || "").trim().toLowerCase();
  const to = (url.searchParams.get("to") || "").trim().toLowerCase();

  if (!from || !to) {
    throw Object.assign(new Error("нужны параметры from и to"), { code: "bad_query" });
  }
  if (!CURRENCY_SLUG.test(from) || !CURRENCY_SLUG.test(to)) {
    throw Object.assign(new Error("from и to должны быть слагами валют"), { code: "bad_query" });
  }

  const pair = rates.pairs[`${from}>${to}`];
  if (!pair) {
    return {
      generatedAt: rates.generatedAt,
      from,
      to,
      found: false,
      hint: "направление не найдено; список слагов — GET /currencies",
    };
  }
  return { generatedAt: rates.generatedAt, from, to, found: true, ...pair };
}

// ---------------------------------------------------------------- бесплатные маршруты

function rootDoc(url) {
  const base = url.origin;
  return {
    service: "RateScout — курсы обменников для ИИ-агентов",
    description:
      "Агрегированные курсы обмена валют и криптовалют с российских обменников. " +
      "Платный доступ по протоколу x402: оплата USDT в сети BNB Chain, без регистрации и API-ключей.",
    pricing: {
      network: NETWORK,
      asset: ASSET,
      assetSymbol: "USDT",
      assetName: ASSET_NAME,
      decimals: DECIMALS,
      assetTransferMethod: TRANSFER_METHOD,
      payTo: WALLET,
      facilitator: FACILITATOR,
    },
    endpoints: {
      free: {
        "GET /": "это описание",
        "GET /health": "проверка живости",
        "GET /sample": "три примера курсов без оплаты",
        "GET /currencies": "список слагов валют",
      },
      paid: Object.fromEntries(
        Object.entries(PAID).map(([p, r]) => [
          `GET ${p}`,
          { priceUsd: r.priceUsd, asset: "USDT", network: NETWORK, description: r.description },
        ]),
      ),
    },
    examples: {
      pair: `${base}/kursy?from=tether-trc20&to=sberbank`,
      top: `${base}/kursy/top?n=20`,
    },
    howToPay:
      "Отправьте GET без заголовков — получите 402 с заголовком PAYMENT-REQUIRED. " +
      "Подпишите Permit2-разрешение на сумму из accepts[0], повторите запрос с " +
      "заголовком PAYMENT-SIGNATURE (base64 JSON PaymentPayload).",
  };
}

async function currenciesDoc(url, ctx) {
  const rates = await loadRates(ctx);
  const slugs = new Set();
  for (const k of Object.keys(rates.pairs)) {
    const p = splitPair(k);
    if (p) {
      slugs.add(p.from);
      slugs.add(p.to);
    }
  }
  return { generatedAt: rates.generatedAt, count: slugs.size, slugs: [...slugs].sort() };
}

async function sampleDoc(ctx) {
  const rates = await loadRates(ctx);
  return {
    generatedAt: rates.generatedAt,
    note: "бесплатный образец; полный доступ — GET /kursy (оплата x402)",
    pairs: topPairs(rates, 3),
  };
}

// ---------------------------------------------------------------- основной вход

async function route(request, ctx) {
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "PAYMENT-SIGNATURE, X-PAYMENT, content-type",
        "access-control-allow-methods": "GET, HEAD, OPTIONS",
      },
    });
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ error: "method_not_allowed" }, 405);
  }

  if (pathname === "/health") {
    return json({ ok: true, network: NETWORK, asset: "USDT", payTo: WALLET });
  }

  if (pathname === "/") {
    return json(rootDoc(url), 200, { "cache-control": "public, max-age=300" });
  }

  if (pathname === "/sample") {
    try {
      return json(await sampleDoc(ctx), 200, { "cache-control": "public, max-age=120" });
    } catch (e) {
      return json({ error: "data_unavailable", detail: String(e.message || e) }, 503);
    }
  }

  if (pathname === "/currencies") {
    try {
      return json(await currenciesDoc(url, ctx), 200, { "cache-control": "public, max-age=600" });
    } catch (e) {
      return json({ error: "data_unavailable", detail: String(e.message || e) }, 503);
    }
  }

  const routeCfg = PAID[pathname];
  if (routeCfg) {
    return handlePaid(request, routeCfg, pathname, url, ctx);
  }

  return json({ error: "not_found", hint: "GET / для списка маршрутов" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, ctx);
    } catch (e) {
      return json({ error: "internal", detail: String(e.message || e) }, 500);
    }
  },
};

// Внимание: именованные экспорты здесь недопустимы.
// Workers считает каждый экспорт точкой входа и падает с
// «Incorrect type for map entry 'ASSET'». Для тестов константы
// берём через globalThis — см. x402-globals.js.
globalThis.__X402_TEST__ = {
  WALLET,
  NETWORK,
  ASSET,
  TRANSFER_METHOD,
  DECIMALS,
  PAID,
  toAtomic,
  buildPaymentRequired,
  paymentRequirements,
  b64encodeJson,
  b64decodeJson,
  splitPair,
  topPairs,
  loadRates,
  route,
};