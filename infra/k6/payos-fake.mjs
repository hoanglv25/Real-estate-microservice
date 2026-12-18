// payOS giả cho thí nghiệm và Newman: không gọi payOS thật, không cần khóa thật.
// Trả lời 3 lệnh payment dùng: tạo link, hủy link, tra cứu; ký `data` bằng PAYOS_CHECKSUM_KEY như payOS.
// Chạy: node infra/k6/payos-fake.mjs  (PAYOS_FAKE_PORT mặc định 3999, PAYOS_CHECKSUM_KEY mặc định 'fake-checksum-key')
// Container payment trỏ vào đây bằng PAYOS_BASE_URL=http://host.docker.internal:3999 và cùng PAYOS_CHECKSUM_KEY.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { setInterval } from 'node:timers';
import { URL } from 'node:url';

const require = createRequire(new URL('../../services/payment/package.json', import.meta.url));
const { NodeCryptoProvider } = require('@payos/node/lib/crypto/node-crypto');

const PORT = Number(process.env.PAYOS_FAKE_PORT || 3999);
const KEY = process.env.PAYOS_CHECKSUM_KEY || 'fake-checksum-key';
const crypto = new NodeCryptoProvider();
const links = new Map(); // orderCode -> { amount, description, status, createdAt, canceledAt }
const counts = { create: 0, cancel: 0, get: 0, other: 0 };

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += String(chunk);
  return raw ? JSON.parse(raw) : {};
}

async function reply(res, data) {
  const signature = await crypto.createSignatureFromObj(data, KEY);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ code: '00', desc: 'success', data, signature }));
}

function info(orderCode, l) {
  return {
    id: `link-${orderCode}`,
    orderCode,
    amount: l.amount,
    amountPaid: 0,
    amountRemaining: l.amount,
    status: l.status,
    createdAt: l.createdAt,
    transactions: [],
    cancellationReason: l.cancellationReason ?? null,
    canceledAt: l.canceledAt ?? null,
  };
}

async function handle(req, res) {
  const url = new URL(req.url ?? '/', 'http://x');
  const cancel = /^\/v2\/payment-requests\/([^/]+)\/cancel$/.exec(url.pathname);
  const get = /^\/v2\/payment-requests\/([^/]+)$/.exec(url.pathname);
  const body = req.method === 'POST' ? await readJson(req) : {};

  if (req.method === 'POST' && url.pathname === '/v2/payment-requests') {
    counts.create++;
    const orderCode = Number(body.orderCode);
    links.set(orderCode, {
      amount: body.amount,
      status: 'PENDING',
      createdAt: new Date().toISOString(),
    });
    return reply(res, {
      bin: '970422',
      accountNumber: '0123456789',
      accountName: 'PAYOS GIA',
      amount: body.amount,
      description: body.description,
      orderCode,
      currency: 'VND',
      paymentLinkId: `link-${orderCode}`,
      status: 'PENDING',
      expiredAt: body.expiredAt,
      checkoutUrl: `http://localhost:${PORT}/web/link-${orderCode}`,
      qrCode: `00020101021238570010A0000007270127${orderCode}`,
    });
  }
  if (req.method === 'POST' && cancel) {
    counts.cancel++;
    const orderCode = Number(cancel[1].replace(/^link-/, ''));
    const l = links.get(orderCode) ?? { amount: 0, createdAt: new Date().toISOString() };
    Object.assign(l, {
      status: 'CANCELLED',
      canceledAt: new Date().toISOString(),
      cancellationReason: String(body.cancellationReason ?? ''),
    });
    links.set(orderCode, l);
    return reply(res, info(orderCode, l));
  }
  if (req.method === 'GET' && get) {
    counts.get++;
    const orderCode = Number(get[1].replace(/^link-/, ''));
    const l = links.get(orderCode);
    if (!l) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ code: '101', desc: 'Không tìm thấy', data: null }));
    }
    return reply(res, info(orderCode, l));
  }
  counts.other++;
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ code: '404', desc: 'payOS giả không có route này', data: null }));
}

createServer((req, res) => {
  handle(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500).end();
  });
}).listen(PORT, process.env.PAYOS_FAKE_HOST || '127.0.0.1', () =>
  console.log(`payOS giả nghe cổng ${PORT}`),
);

setInterval(() => console.log(`[payos-fake] ${JSON.stringify(counts)}`), 15000).unref();
