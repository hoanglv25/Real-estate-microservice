// Chạy một thí nghiệm và lưu kết quả THÔ (T6.1, C41: commit vào infra/k6/results/).
//
//   pnpm exp:run e1 [--target gateway|rental] [--vus 50] [--listing <id>] [--label x] [--trial] [--settle 5]
//   pnpm exp:run e2 [--vus 10] [--label x] [--trial]     # tự dừng container re-listing ở giây 15, bật lại ở giây 40
//   pnpm exp:run e3 [--vus 5] [--label x] [--trial]      # tắt re-rabbitmq, đặt cọc + webhook, bật lại, đo hội tụ
//
// Mọi thí nghiệm có đặt cọc nên payment tạo link payOS: run.mjs từ chối chạy khi container payment không trỏ vào
// payOS giả (thiếu PAYOS_BASE_URL), trừ khi thêm --real-payos. Xem mục "payOS giả" trong README.
//
// Trình tự: ảnh chụp trước → k6 trong Docker (network realestate-net) → chờ `--settle` giây (outbox kịp gửi) →
// ảnh chụp sau → result.json (đếm lại từ file thô) + meta.json (commit, máy, cấu hình đang chạy của container).
// Cần: compose profile dev + apps đang chạy; biến SEED_USER_PASSWORD (mật khẩu seed, không ghi vào file nào).
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { readRootEnv, takeSnapshot } from './snapshot.mjs';

const k6Dir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(k6Dir, '..', '..');

/** Thí nghiệm đã có kịch bản. T6.2/T6.3 thêm E2, E3… vào đây. */
const EXPERIMENTS = {
  e1: { script: 'e1-concurrent-deposit.js', request: 'deposit', metric: 'deposit_status', vus: 50 },
  // E2: tắt listing giữa lúc có tải. `fault`: run.mjs dừng/bật container khi k6 in dòng `ready` (setup xong),
  // cùng mốc giây với biến DOWN_AT/UP_AT của kịch bản để tag `phase` khớp thời điểm sự cố.
  e2: {
    script: 'e2-listing-down.js',
    request: 'deposit',
    metric: 'deposit_status',
    readMetric: 'read_status',
    vus: 10,
    fault: { container: 're-listing', ready: /E2: /, downAt: 15, upAt: 40 },
  },
  // E3: không dùng k6 (cần đọc payment_db để gửi webhook có chữ ký, đo outbox theo thời gian), chạy bằng Node.
  e3: { runner: 'e3-rabbitmq-down.mjs', vus: 5 },
};
const K6_IMAGE = process.env.K6_IMAGE || 'grafana/k6:1.8.2';
const NETWORK = 'realestate-net';
/** Container có cấu hình ảnh hưởng số đo; chỉ chép biến khớp CONFIG_NAME, không bao giờ chép bí mật. */
const CONTAINERS = [
  're-api-gateway',
  're-identity',
  're-listing',
  're-rental',
  're-payment',
  're-notification',
];
const CONFIG_NAME = /TIMEOUT|RETR|TTL|RATE_LIMIT|PREFETCH|_SECONDS$|_MS$/;
const SECRET_NAME = /KEY|SECRET|PASSWORD|TOKEN|URL|DSN/;

function fail(msg) {
  console.error(`Lỗi: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const [exp, ...rest] = argv;
  const opts = { exp, target: 'gateway', settle: 5, trial: false, realPayos: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--trial') opts.trial = true;
    else if (a === '--real-payos') opts.realPayos = true;
    else if (['--target', '--vus', '--listing', '--label', '--settle'].includes(a))
      opts[a.slice(2)] = rest[++i];
    else fail(`Tham số lạ: ${a}`);
  }
  if (!EXPERIMENTS[opts.exp])
    fail(`Thí nghiệm "${opts.exp}" chưa có. Có: ${Object.keys(EXPERIMENTS).join(', ')}`);
  opts.vus = Number(opts.vus ?? EXPERIMENTS[opts.exp].vus);
  opts.settle = Number(opts.settle);
  if (!['gateway', 'rental'].includes(opts.target)) fail('--target phải là gateway hoặc rental');
  if (!Number.isInteger(opts.vus) || opts.vus < 1 || opts.vus > 200)
    fail('--vus phải từ 1 đến 200');
  if (!Number.isFinite(opts.settle) || opts.settle < 0) fail('--settle phải là số giây ≥ 0');
  if (opts.label && !/^[a-z0-9-]+$/.test(opts.label))
    fail('--label chỉ gồm a-z, 0-9, dấu gạch ngang');
  return opts;
}

const sh = (cmd, args) =>
  execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const trySh = (cmd, args) => {
  try {
    return sh(cmd, args);
  } catch {
    return null;
  }
};

/** Tin RENT còn AVAILABLE đầu tiên, hỏi qua gateway đã publish ra máy (route công khai). */
async function pickListing(env) {
  const base = process.env.GATEWAY_URL || `http://localhost:${env.GATEWAY_PORT || 8080}`;
  const res = await fetch(`${base}/api/v1/listings?listingType=RENT&available=true&pageSize=50`);
  if (!res.ok) fail(`Không tìm được tin qua ${base}: HTTP ${res.status}. Gateway đang chạy chưa?`);
  const body = await res.json();
  if (!body.data?.length)
    fail('Không còn tin RENT nào AVAILABLE (seed:listings hoặc reset dữ liệu)');
  return body.data[0].id;
}

/** Container payment có trỏ vào payOS giả không (chỉ xem có PAYOS_BASE_URL, không đọc giá trị khóa). */
function paymentUsesFakePayos() {
  const raw = trySh('docker', ['inspect', '--format', '{{json .Config.Env}}', 're-payment']);
  if (!raw) return null;
  return JSON.parse(raw).some((kv) => kv.startsWith('PAYOS_BASE_URL=') && kv.length > 15);
}

/** Biến cấu hình đang chạy thật trong container (docker inspect), lọc bỏ mọi tên giống bí mật. */
function runningConfig() {
  const out = {};
  for (const name of CONTAINERS) {
    const raw = trySh('docker', ['inspect', '--format', '{{json .Config.Env}}', name]);
    if (!raw) {
      out[name] = null;
      continue;
    }
    out[name] = Object.fromEntries(
      JSON.parse(raw)
        .map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)])
        .filter(([k]) => CONFIG_NAME.test(k) && !SECRET_NAME.test(k))
        .sort(([a], [b]) => a.localeCompare(b)),
    );
  }
  return out;
}

const JWT = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;

/**
 * Kết quả được commit vào repo công khai (C41) nên không được chứa token:
 * 1. `--summary-export` của k6 chép nguyên dữ liệu `setup()` (access token của người thuê) vào `setup_data` → chỉ giữ
 *    `listingId`.
 * 2. Quét mọi file trong thư mục kết quả, chuỗi dạng JWT nào còn sót thì che. Trả số chỗ đã che.
 */
export function sanitizeResults(dir) {
  const summaryFile = join(dir, 'summary.json');
  try {
    const summary = JSON.parse(readFileSync(summaryFile, 'utf8'));
    if (summary.setup_data)
      summary.setup_data = { listingId: summary.setup_data.listingId ?? null };
    writeFileSync(summaryFile, JSON.stringify(summary, null, 2) + '\n');
  } catch {
    // k6 lỗi trước khi ghi summary: không có gì để làm sạch
  }
  let redacted = 0;
  for (const file of readdirSync(dir)) {
    const path = join(dir, file);
    const text = readFileSync(path, 'utf8');
    const clean = text.replace(JWT, () => {
      redacted += 1;
      return '[đã che token]';
    });
    if (clean !== text) writeFileSync(path, clean);
  }
  return redacted;
}

/** Phân vị theo nội suy tuyến tính trên mẫu đã sắp xếp (cùng cách k6 tính trend). */
function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return +(sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo)).toFixed(2);
}

/** Đếm lại từ file thô của k6 (NDJSON): status/mã lỗi và độ trễ của request được đo. */
export function aggregate(rawFile, { request, metric, readMetric }) {
  const counts = {};
  const durations = [];
  const phases = {}; // chỉ có khi kịch bản gắn tag `phase` (E2): số đo tách trước/trong/sau sự cố
  const phaseOf = (name) =>
    (phases[name] ??= { byStatusAndCode: {}, reads: {}, durations: [], firstOkAt: null });
  for (const line of readFileSync(rawFile, 'utf8').split('\n')) {
    if (!line.startsWith('{')) continue;
    const p = JSON.parse(line);
    if (p.type !== 'Point') continue;
    const tags = p.data.tags ?? {};
    if (p.metric === metric) {
      const key = `${tags.status} ${tags.code}`;
      counts[key] = (counts[key] || 0) + p.data.value;
      if (tags.phase) {
        const ph = phaseOf(tags.phase);
        ph.byStatusAndCode[key] = (ph.byStatusAndCode[key] || 0) + p.data.value;
      }
    } else if (readMetric && p.metric === readMetric && tags.phase) {
      const key = `${tags.req} ${tags.status}`;
      const ph = phaseOf(tags.phase);
      ph.reads[key] = (ph.reads[key] || 0) + p.data.value;
    } else if (p.metric === 'http_req_duration' && tags.name === request) {
      durations.push(p.data.value);
      if (tags.phase) {
        const ph = phaseOf(tags.phase);
        ph.durations.push(p.data.value);
        if (tags.status === '201' && (!ph.firstOkAt || p.data.time < ph.firstOkAt))
          ph.firstOkAt = p.data.time;
      }
    }
  }
  durations.sort((a, b) => a - b);
  const byStatus = {};
  for (const [key, n] of Object.entries(counts)) {
    const status = key.split(' ')[0];
    byStatus[status] = (byStatus[status] || 0) + n;
  }
  const byPhase = {};
  for (const [name, ph] of Object.entries(phases)) {
    const d = ph.durations.sort((a, b) => a - b);
    byPhase[name] = {
      total: d.length,
      byStatusAndCode: ph.byStatusAndCode,
      reads: ph.reads,
      latencyMs: { p50: percentile(d, 0.5), p95: percentile(d, 0.95), max: d.at(-1) ?? null },
      firstOkAt: ph.firstOkAt,
    };
  }
  return {
    request,
    total: durations.length,
    ...(Object.keys(byPhase).length > 0 && { byPhase }),
    byStatus,
    byStatusAndCode: counts,
    latencyMs: {
      min: durations[0] ?? null,
      p50: percentile(durations, 0.5),
      p90: percentile(durations, 0.9),
      p95: percentile(durations, 0.95),
      max: durations.at(-1) ?? null,
    },
  };
}

/**
 * Chạy k6 trong Docker, in log trực tiếp. Có `fault` thì khi log có dòng `ready` (setup xong, bắt đầu tải) hẹn
 * `docker stop <container>` sau `downAt` giây và `docker start` sau `upAt` giây; trả mốc thời gian thật của hai lệnh.
 */
function runK6(args, fault) {
  return new Promise((resolveRun) => {
    const child = spawn('docker', args, { env: process.env });
    const faults = [];
    let log = '';
    let armed = false;
    const docker = (action) => {
      const res = trySh('docker', [action, fault.container]);
      faults.push({
        action,
        container: fault.container,
        at: new Date().toISOString(),
        ok: res !== null,
      });
      console.log(`[run.mjs] docker ${action} ${fault.container}: ${res !== null ? 'OK' : 'LỖI'}`);
    };
    const onData = (chunk) => {
      const text = chunk.toString();
      log += text;
      process.stdout.write(text);
      if (fault && !armed && fault.ready.test(log)) {
        armed = true;
        setTimeout(() => docker('stop'), fault.downAt * 1000);
        setTimeout(() => docker('start'), fault.upAt * 1000);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', (status) => resolveRun({ status, log, faults }));
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const exp = EXPERIMENTS[opts.exp];
  if (!process.env.SEED_USER_PASSWORD) {
    fail(
      "Thiếu SEED_USER_PASSWORD (mật khẩu seed). PowerShell: $env:SEED_USER_PASSWORD='...'; pnpm exp:run e1",
    );
  }
  if (!trySh('docker', ['network', 'inspect', NETWORK])) {
    fail(`Không thấy network Docker ${NETWORK}. Chạy compose --profile dev --profile apps trước.`);
  }
  const fakePayos = paymentUsesFakePayos();
  if (!fakePayos && !opts.realPayos) {
    fail(
      'Container re-payment không trỏ vào payOS giả (thiếu PAYOS_BASE_URL): mỗi đơn sẽ tạo link payOS thật. ' +
        'Bật payOS giả theo README (mục "payOS giả"), hoặc thêm --real-payos nếu chắc chắn khóa là môi trường thử.',
    );
  }
  const env = readRootEnv();
  const listingId = exp.runner ? null : opts.listing || (await pickListing(env));

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  const name = [stamp, opts.target, opts.label].filter(Boolean).join('-');
  const outDir = opts.trial
    ? join(k6Dir, 'results', '_trial', `${opts.exp}-${name}`)
    : join(k6Dir, 'results', opts.exp, name);
  mkdirSync(outDir, { recursive: true });
  const inContainer = '/k6/' + relative(k6Dir, outDir).split('\\').join('/');
  console.log(
    `Thí nghiệm ${opts.exp}: tin ${listingId ?? 'mỗi người một tin'}, ${opts.vus} người, đích ${opts.target}\nKết quả: ${relative(repo, outDir)}`,
  );

  const meta = {
    experiment: opts.exp,
    script: `infra/k6/${exp.script}`,
    target: opts.target,
    vus: opts.vus,
    listingId,
    label: opts.label ?? null,
    trial: opts.trial,
    settleSeconds: opts.settle,
    startedAt: new Date().toISOString(),
    git: {
      commit: trySh('git', ['-C', repo, 'rev-parse', 'HEAD']),
      branch: trySh('git', ['-C', repo, 'rev-parse', '--abbrev-ref', 'HEAD']),
      dirty: Boolean(
        trySh('git', ['-C', repo, 'status', '--porcelain', '--', 'services', 'infra/compose']),
      ),
    },
    machine: {
      platform: `${os.platform()} ${os.release()}`,
      cpu: os.cpus()[0]?.model ?? null,
      cpus: os.cpus().length,
      memoryGb: +(os.totalmem() / 2 ** 30).toFixed(1),
      docker: trySh('docker', ['version', '--format', '{{.Server.Version}}']),
    },
    k6: { image: K6_IMAGE, version: trySh('docker', ['run', '--rm', K6_IMAGE, 'version']) },
    payos: fakePayos ? 'fake (PAYOS_BASE_URL)' : 'real',
    config: runningConfig(),
  };

  writeFileSync(
    join(outDir, 'snapshot-before.json'),
    JSON.stringify(takeSnapshot({ listingId }), null, 2) + '\n',
  );

  if (exp.runner) {
    await runNodeExperiment(opts, exp, env, meta, outDir);
    return;
  }

  const k6 = await runK6(
    [
      'run',
      '--rm',
      '--network',
      NETWORK,
      '-e',
      `TARGET=${opts.target}`,
      '-e',
      `VUS=${opts.vus}`,
      '-e',
      `LISTING_ID=${listingId}`,
      ...(exp.fault ? ['-e', `DOWN_AT=${exp.fault.downAt}`, '-e', `UP_AT=${exp.fault.upAt}`] : []),
      '-e',
      'SEED_USER_PASSWORD', // giá trị lấy từ môi trường của lệnh này, không nằm trên dòng lệnh
      '-v',
      `${k6Dir}:/k6`,
      K6_IMAGE,
      'run',
      '--quiet',
      '--out',
      `json=${inContainer}/raw.json`,
      '--summary-export',
      `${inContainer}/summary.json`,
      `/k6/${exp.script}`,
    ],
    exp.fault,
  );
  writeFileSync(join(outDir, 'k6.log'), k6.log);
  meta.k6.exitCode = k6.status;
  if (exp.fault) {
    meta.fault = { ...exp.fault, ready: String(exp.fault.ready), events: k6.faults };
    const up = k6.faults.find((f) => f.action === 'start')?.at;
    if (!up) console.warn('Cảnh báo: chưa bật lại được container, kiểm tra docker ps');
  }
  const redacted = sanitizeResults(outDir);
  if (redacted > 0)
    console.warn(`Cảnh báo: đã che ${redacted} chuỗi giống token còn sót trong kết quả`);
  meta.finishedAt = new Date().toISOString();

  if (opts.settle > 0) await new Promise((r) => setTimeout(r, opts.settle * 1000));
  writeFileSync(
    join(outDir, 'snapshot-after.json'),
    JSON.stringify(takeSnapshot({ listingId }), null, 2) + '\n',
  );
  writeFileSync(join(outDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  if (k6.status !== 0)
    fail(`k6 thoát mã ${k6.status}, xem ${relative(repo, join(outDir, 'k6.log'))}`);

  const result = aggregate(join(outDir, 'raw.json'), exp);
  const restartedAt = meta.fault?.events.find((f) => f.action === 'start')?.at;
  if (restartedAt && result.byPhase?.after?.firstOkAt) {
    // Thời gian hồi phục: từ lúc lệnh bật container trả về tới request đặt cọc 201 đầu tiên sau đó
    result.recoverySeconds = +(
      (Date.parse(result.byPhase.after.firstOkAt) - Date.parse(restartedAt)) /
      1000
    ).toFixed(2);
  }
  writeFileSync(join(outDir, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log('\nKết quả (đếm từ raw.json):');
  console.log(
    JSON.stringify(
      {
        byStatus: result.byStatus,
        byStatusAndCode: result.byStatusAndCode,
        latencyMs: result.latencyMs,
        byPhase: result.byPhase,
        recoverySeconds: result.recoverySeconds,
      },
      null,
      2,
    ),
  );
}

/** Thí nghiệm chạy bằng Node (E3): module `exp.runner` tự tạo sự cố và tự đo, run.mjs lo ảnh chụp, meta, lưu file. */
async function runNodeExperiment(opts, exp, env, meta, outDir) {
  const mod = await import(new URL(exp.runner, import.meta.url).href);
  const base = process.env.GATEWAY_URL || `http://localhost:${env.GATEWAY_PORT || 8080}`;
  let run;
  try {
    run = await mod.runE3({
      vus: opts.vus,
      base,
      password: process.env.SEED_USER_PASSWORD,
      checksumKey: process.env.PAYOS_FAKE_CHECKSUM_KEY || 'fake-checksum-key',
    });
  } catch (err) {
    // Sự cố đã gây ra phải được gỡ dù kịch bản lỗi giữa chừng
    trySh('docker', ['start', 're-rabbitmq']);
    throw err;
  }
  meta.listingIds = run.listingIds;
  meta.fault = { container: 're-rabbitmq', events: run.faults };
  meta.finishedAt = new Date().toISOString();
  writeFileSync(join(outDir, 'run.log'), run.log);
  if (opts.settle > 0) await new Promise((r) => setTimeout(r, opts.settle * 1000));
  writeFileSync(
    join(outDir, 'snapshot-after.json'),
    JSON.stringify(takeSnapshot(), null, 2) + '\n',
  );
  writeFileSync(join(outDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
  writeFileSync(join(outDir, 'result.json'), JSON.stringify(run.result, null, 2) + '\n');
  const redacted = sanitizeResults(outDir);
  if (redacted > 0)
    console.warn(`Cảnh báo: đã che ${redacted} chuỗi giống token còn sót trong kết quả`);
  const { timeline, ...convergence } = run.result.convergence;
  console.log('\nKết quả:');
  console.log(
    JSON.stringify(
      {
        depositsWhileRabbitDown: run.result.depositsWhileRabbitDown,
        outbox: run.result.outbox,
        convergence: { ...convergence, samples: timeline.length },
        processedEvents: run.result.processedEvents,
      },
      null,
      2,
    ),
  );
}

// Chỉ chạy khi gọi trực tiếp (cho phép import `aggregate` để kiểm)
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => fail(err.stack || String(err)));
}
