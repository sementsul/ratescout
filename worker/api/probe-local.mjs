// Быстрая проверка локального воркера: node probe-local.mjs
const BASE = process.env.BASE || "http://127.0.0.1:8799";

const paths = [
  "/health",
  "/",
  "/sample",
  "/currencies",
  "/kursy?from=tether-trc20&to=sberbank",
  "/kursy/top?n=2",
];

for (const p of paths) {
  try {
    const r = await fetch(BASE + p, { signal: AbortSignal.timeout(40000) });
    const body = await r.text();
    let preview = body.replace(/\s+/g, " ").slice(0, 220);
    console.log(`${r.status}  ${p}`);
    console.log(`      ${preview}`);
  } catch (e) {
    console.log(`ERR  ${p}  ${e.message}`);
  }
}