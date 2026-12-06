// Проверка 402 и структуры ответа на локальном воркере: node check-402.mjs
const BASE = process.env.BASE || "http://127.0.0.1:8799";

const r = await fetch(`${BASE}/kursy?from=tether-trc20&to=sberbank`);
console.log("статус:", r.status);
console.log("PAYMENT-REQUIRED есть:", !!r.headers.get("PAYMENT-REQUIRED"));

const pr = JSON.parse(Buffer.from(r.headers.get("PAYMENT-REQUIRED"), "base64").toString("utf8"));
console.log("\n--- PaymentRequired ---");
console.log(JSON.stringify(pr, null, 2));

// теперь прогоняем эти требования через настоящий фасилитатор
// с заведомо невалидной подписью: он должен ответить isValid:false,
// а не «unknown network» — это докажет, что BNB им поддержан.
const req = pr.accepts[0];
const forged = Buffer.from(JSON.stringify({
  x402Version: 2,
  resource: pr.resource,
  accepted: req,
  payload: {
    signature: "0x" + "ab".repeat(65),
    authorization: {
      from: "0x857b06519E91e3A54538791bDbb0E22373e36b66",
      to: req.payTo,
      value: req.amount,
      validAfter: "0",
      validBefore: "9999999999",
      nonce: "0x" + "11".repeat(32),
    },
  },
})).toString("base64");

const v = await fetch(`${BASE}/kursy?from=tether-trc20&to=sberbank`, {
  headers: { "PAYMENT-SIGNATURE": forged },
});
const vb = await v.text();
console.log("\n--- ответ на поддельную подпись ---");
console.log("статус:", v.status);
console.log(vb.replace(/\s+/g, " ").slice(0, 400));