// Điều khiển cụm 3 máy (máy 1 Primary · máy 2 Secondary · Node 3 trọng tài).
//   node deploy/cluster.mjs ip                                  liệt kê IP LAN của máy này
//   node deploy/cluster.mjs init <IP_MAY1> <IP_MAY2> <IP_NODE3>  ghi deploy/cluster.env (chạy trên CẢ 3 máy, cùng giá trị)
//   node deploy/cluster.mjs init --rehearsal                    tập dượt: cả 3 "máy" chạy trên laptop này
//   node deploy/cluster.mjs up 1 | up 2 | up 3 | up all         dựng node (máy 1 → Node 3 → máy 2); kiểm tra máy trước (--skip-checks để bỏ)
//   node deploy/cluster.mjs down 1|2|3|all [--wipe]              dừng node (--wipe: xoá sạch dữ liệu để làm lại từ đầu)
//   node deploy/cluster.mjs status                              trạng thái cả cụm (= node deploy/clusterctl.mjs status)
//   node deploy/cluster.mjs doctor                              kiểm tra máy: Docker, RAM, cổng, IP, đồng hồ (= clusterctl doctor)
//   node deploy/cluster.mjs failback                            (trên MÁY 1) đưa Primary về lại máy 1 sau demo failover
//   node deploy/cluster.mjs scale <N> [1|2|all]                 chạy N bản booking-service (1 laptop: mặc định cả 2 máy)
//   node deploy/cluster.mjs scale-gateway <1..5> [1|2|3|all]    chạy N gateway MỖI MÁY (cổng 3000.. / 3100..) và nạp lại bộ cân bằng tải (máy 3)
//   node deploy/cluster.mjs lb-rate <yêu cầu/giây>              đổi giới hạn yêu cầu/giây của MỖI IP ở bộ cân bằng tải (mặc định 200; tập dượt tải từ 1 laptop: nâng lên)
//   node deploy/cluster.mjs policy                              (trên MÁY 1) áp lại policy RabbitMQ: giới hạn giao lại + hàng đợi thư hỏng
//   node deploy/cluster.mjs isolate                             (1 laptop) cắt mạng máy 1, bấm Enter để nối lại; heal: nối lại thủ công
//   node deploy/cluster.mjs sync on|off                         (1 laptop) bật/tắt commit đồng bộ lúc chạy (demo mất vé khi cắt mạng)
//   node deploy/cluster.mjs queue [on|off <suất>] [--in=90|--at=20:00]  phòng chờ ảo lúc mở bán, có thể đặt giờ mở bán (không tham số: xem các hàng)
//   node deploy/cluster.mjs obs on|off                              Prometheus + Grafana bản gọn trên máy 2 (cổng 9090 / 3300)
//   node deploy/cluster.mjs trace on|off                            trace phân tán (Jaeger :16686), khởi động lại dịch vụ lần lượt từng máy
//   node deploy/cluster.mjs load [--rates=10,20,40,60,80] [--step=20]  đo sức chịu giữ ghế bằng k6 (trong Docker)
//   node deploy/cluster.mjs backup [inventory|booking] [--type=full|diff|incr]   sao lưu pgBackRest (backup info: liệt kê)
//   node deploy/cluster.mjs restore-drill [booking|inventory] [--to=<thời điểm>]  khôi phục thử vào container tạm và so số liệu
import { spawnSync, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(DIR, 'cluster.env');
const [cmd, ...args] = process.argv.slice(2);
const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;

function lanIps() {
  return Object.entries(os.networkInterfaces())
    .filter(([name]) => !/vEthernet|VMware|VirtualBox|Loopback|WSL|docker|Hyper-V/i.test(name))
    .flatMap(([name, addrs]) => addrs.filter((a) => a.family === 'IPv4' && !a.internal).map((a) => ({ name, ip: a.address })));
}

// Khoá quản trị mặc định cho demo: giống nhau trên 3 máy mà không cần chép tay (demo/lib.mjs dùng cùng công thức)
export function demoAdminToken(ip1, ip2, ip3) {
  return crypto.createHash('sha256').update(`ptit-cinema|${ip1}|${ip2}|${ip3}`).digest('hex').slice(0, 32);
}
// Mật khẩu Redis mặc định cho demo: cùng cách suy ra -> 3 máy giống nhau mà không cần chép tay.
// Chạy thật: init ... --redis-password=<chuỗi bí mật>
export function demoRedisPassword(ip1, ip2, ip3) {
  return crypto.createHash('sha256').update(`ptit-cinema-redis|${ip1}|${ip2}|${ip3}`).digest('hex').slice(0, 24);
}

export function readEnv() {
  if (!fs.existsSync(ENV_FILE)) throw new Error('Chưa có deploy/cluster.env -> chạy: node deploy/cluster.mjs init <IP_MAY1> <IP_MAY2> <IP_NODE3>');
  const env = Object.fromEntries(fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => l.split('=').map((x) => x.trim())));
  if (!env.NODE3_IP) throw new Error('cluster.env thiếu NODE3_IP (bản cũ 2 máy) -> chạy lại "init" với 3 IP');
  if (!env.ADMIN_TOKEN) { // cluster.env tạo từ bản cũ: bổ sung khoá quản trị
    env.ADMIN_TOKEN = demoAdminToken(env.NODE1_IP, env.NODE2_IP, env.NODE3_IP);
    fs.appendFileSync(ENV_FILE, `ADMIN_TOKEN=${env.ADMIN_TOKEN}\n`);
  }
  if (!env.REDIS_PASSWORD) { // bản cũ chưa có mật khẩu Redis: bổ sung (compose dựng lại Redis và các dịch vụ dùng nó)
    env.REDIS_PASSWORD = demoRedisPassword(env.NODE1_IP, env.NODE2_IP, env.NODE3_IP);
    fs.appendFileSync(ENV_FILE, `REDIS_PASSWORD=${env.REDIS_PASSWORD}\n`);
  }
  applyGatewayEnv(env);
  return env;
}

// ---- Nhiều gateway mỗi máy: máy 1 cổng 3000.., máy 2 cổng 3100.. (deploy/nodeN/docker-compose.yml: api-gateway, api-gateway-2..5)
export const MAX_GW = 5;
export function gwServers(env, k) {
  const one = (ip, base) => Array.from({ length: k }, (_, i) => `server ${ip}:${base + i} max_fails=0;`);
  return [...one(env.NODE1_IP, 3000), ...one(env.NODE2_IP, 3100)].join(' ');
}
// Biến cho docker compose (độ ưu tiên cao hơn --env-file): số gateway mỗi máy + danh sách máy chủ cho nginx
function applyGatewayEnv(env) {
  const k = Math.min(MAX_GW, Math.max(1, Number(env.GW_PER_NODE) || 1));
  env.GW_PER_NODE = String(k);
  process.env.GW_PER_NODE = env.GW_PER_NODE;
  process.env.GW_SERVERS = gwServers(env, k);
}
function setEnvKey(key, value) {
  const txt = fs.readFileSync(ENV_FILE, 'utf8');
  const re = new RegExp(`^${key}=.*$`, 'm');
  fs.writeFileSync(ENV_FILE, re.test(txt) ? txt.replace(re, `${key}=${value}`) : txt.replace(/\s*$/, '\n') + `${key}=${value}\n`);
}
const gwExtras = (from, to) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => `api-gateway-${from + i}`);
// Đích thu số liệu Prometheus của mọi gateway (file_sd: Prometheus tự đọc lại khi file đổi)
function writeGatewayTargets(env) {
  const t = path.join(DIR, 'obs', 'targets');
  fs.mkdirSync(t, { recursive: true });
  const k = Number(env.GW_PER_NODE) || 1;
  const groups = [1, 2].flatMap((node) => Array.from({ length: k }, (_, i) =>
    ({ targets: [`${env[`NODE${node}_IP`]}:${(node === 1 ? 3000 : 3100) + i}`], labels: { node: `node${node}`, gw: String(i + 1) } })));
  fs.writeFileSync(path.join(t, 'gateway.json'), JSON.stringify(groups, null, 2));
}

const rehearsal = (env) => env.NODE1_IP === env.NODE2_IP && env.NODE2_IP === env.NODE3_IP;
// Tập dượt 1 máy: các container gọi nhau qua host.docker.internal (cố định, không phụ thuộc IP Wi-Fi);
// còn lệnh chạy trên chính laptop thì gọi localhost
export const REHEARSAL_HOST = 'host.docker.internal';
const local = (h) => (h === REHEARSAL_HOST ? 'localhost' : h);

function run(argv) {
  const r = spawnSync('docker', argv, { stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

// Công cụ vận hành (xem trạng thái, kiểm tra máy) nằm riêng ở clusterctl.mjs
const ctl = (...a) => spawnSync(process.execPath, [path.join(DIR, 'clusterctl.mjs'), ...a], { stdio: 'inherit' }).status;

// Chờ container báo "healthy" (healthcheck trong compose) trước khi dựng nút tiếp theo:
// 3 nút cùng khởi động trên 1 laptop tranh CPU, standby clone khi Primary chưa sẵn sàng sẽ phải thử lại nhiều lần.
async function waitHealthy(containers, timeoutS = 240) {
  const t0 = Date.now();
  process.stdout.write(`Chờ ${containers.join(', ')} sẵn sàng `);
  while (Date.now() - t0 < timeoutS * 1000) {
    const r = spawnSync('docker', ['inspect', '-f', '{{.State.Health.Status}}', ...containers], { encoding: 'utf8' });
    const states = (r.stdout || '').trim().split(/\r?\n/);
    if (r.status === 0 && states.length === containers.length && states.every((s) => s === 'healthy')) {
      console.log(`✔ (${Math.round((Date.now() - t0) / 1000)} s)`);
      return true;
    }
    process.stdout.write('.');
    await new Promise((res) => setTimeout(res, 3000));
  }
  console.log(' ✘ quá thời gian — xem: docker logs ' + containers[0]);
  return false;
}
const GATE = { 1: ['pg-inv-node1', 'pg-book-node1'], 3: ['pg-inv-witness', 'pg-book-witness'] };

function composeArgs(env, node) {
  return ['compose', ...['docker-compose.yml', rehearsal(env) ? 'rehearsal.yml' : 'lan.yml'].flatMap((f) => ['-f', path.join(DIR, `node${node}`, f)]), '--env-file', ENV_FILE];
}
function compose(env, node, ...rest) {
  run([...composeArgs(env, node), ...rest]);
}

// `up` có thử lại: lần dựng đầu trên laptop đang build, một container có thể chết lần khởi động đầu
// (vd. RabbitMQ đọc .erlang.cookie trước khi kịp đổi quyền -> eacces, restart policy tự chữa sau vài giây)
// nhưng compose đã kết luận "dependency failed" và bỏ dở các container phía sau. `up -d` lặp lại là an toàn.
async function composeUp(env, node, extra) {
  for (let attempt = 1; ; attempt++) {
    const r = spawnSync('docker', [...composeArgs(env, node), 'up', '-d', ...(attempt === 1 ? extra : [])], { stdio: 'inherit' });
    if (r.status === 0) return;
    if (attempt === 3) process.exit(r.status ?? 1);
    console.log(`\n⚠ Node ${node}: compose chưa dựng xong (thường do một container chết ở lần khởi động đầu rồi tự lên lại). Thử lại sau 10 s (lần ${attempt + 1}/3)…`);
    await new Promise((res) => setTimeout(res, 10_000));
  }
}

/**
 * Policy cho hàng đợi vé (cách chuẩn để đổi tham số hàng đợi ĐANG CHẠY — khai báo lại với tham số khác thì
 * RabbitMQ từ chối PRECONDITION_FAILED và dịch vụ khởi động lại liên tục):
 *   delivery-limit 20: một thông điệp làm consumer chết / bị giao lại quá 20 lần -> chuyển sang booking.confirmed.dlq
 *   thay vì quay vòng mãi (thư độc). Thử lại có giãn cách do notification-service tự làm (hàng chờ có TTL).
 * Policy lưu trong metadata của cụm RabbitMQ, áp một lần trên một nút là đủ cho cả 3.
 */
// Policy là của CẢ CỤM: áp qua nút RabbitMQ nào cũng được. Nút đầu tiên lên một mình chưa chạy hẳn (chờ nút khác vào cụm)
// nên lệnh này được gọi sau nút CUỐI CÙNG của lượt `up`; trên 3 máy thật, máy lên sau cùng sẽ áp thành công.
const RABBITS = ['rabbitmq-node1', 'rabbitmq-node2', 'rabbitmq-node3'];
async function applyRabbitPolicy(candidates = RABBITS, tries = 20) {
  const def = JSON.stringify({ 'delivery-limit': 20, 'dead-letter-exchange': '', 'dead-letter-routing-key': 'booking.confirmed.dlq' });
  const local = candidates.filter((ct) => spawnSync('docker', ['inspect', ct], { stdio: 'ignore' }).status === 0);
  let last = 'không có container RabbitMQ nào trên máy này';
  for (let i = 0; i < tries && local.length; i++) {
    for (const ct of local) {
      const r = spawnSync('docker', ['exec', ct, 'rabbitmqctl', '-q', 'set_policy', '--apply-to', 'queues', '--priority', '10',
        'booking-confirmed', '^booking\\.confirmed$', def], { encoding: 'utf8' });
      if (r.status === 0) { console.log(`✔ RabbitMQ policy "booking-confirmed" (qua ${ct}): delivery-limit 20 → booking.confirmed.dlq`); return true; }
      last = (r.stderr || r.stdout || '').trim().split('\n').find((l) => /error|Error/.test(l)) || (r.stderr || '').trim().split('\n')[0];
    }
    if (i < tries - 1) await new Promise((res) => setTimeout(res, 3000));
  }
  console.log(`✘ Chưa áp được policy RabbitMQ (${last}). Nút RabbitMQ chưa vào cụm thì đây là bình thường: lệnh up trên máy còn lại sẽ áp, hoặc chạy node deploy/cluster.mjs policy`);
  return false;
}

// Thứ tự dựng: máy 1 (Primary) -> Node 3 (witness cần Primary) -> máy 2 (Standby clone từ Primary)
const nodes = (x) => (x === 'all' ? ['1', '3', '2'] : ['1', '2', '3'].includes(x) ? [x] : (console.error('Chọn node: 1, 2, 3 hoặc all'), process.exit(1)));

async function getJson(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    return await res.json();
  } catch (e) {
    return { error: e.cause?.code || e.message };
  }
}

if (cmd === 'ip') {
  lanIps().forEach(({ name, ip }) => console.log(`${ip.padEnd(16)} ${name}`));
} else if (cmd === 'init') {
  let ips = args.filter((a) => !a.startsWith('--'));
  if (args.includes('--rehearsal')) ips = [REHEARSAL_HOST, REHEARSAL_HOST, REHEARSAL_HOST];
  if (ips.length !== 3 || !ips.every((ip) => IPV4.test(ip) || ip === REHEARSAL_HOST)) {
    console.error('Cách dùng: node deploy/cluster.mjs init <IP_MAY1> <IP_MAY2> <IP_NODE3>   (xem IP: node deploy/cluster.mjs ip)');
    process.exit(1);
  }
  const [ip1, ip2, ip3] = ips;
  // Khoá quản trị cho /dev/* và /lab/*: --admin-token=<chuỗi bí mật> (cùng giá trị trên cả 3 máy).
  // Không truyền -> giữ khoá cũ trong cluster.env, hoặc suy ra từ 3 IP (đủ cho demo LAN, KHÔNG dùng khi chạy thật).
  const given = args.find((a) => a.startsWith('--admin-token='))?.slice('--admin-token='.length);
  const old = fs.existsSync(ENV_FILE) ? /^ADMIN_TOKEN=(.+)$/m.exec(fs.readFileSync(ENV_FILE, 'utf8'))?.[1]?.trim() : '';
  const adminToken = given || old || demoAdminToken(ip1, ip2, ip3);
  if (!given && !old) console.log('⚠ ADMIN_TOKEN được suy ra từ IP (chỉ hợp cho demo). Chạy thật: init <IP1> <IP2> <IP3> --admin-token=<chuỗi bí mật>');
  const givenRedis = args.find((a) => a.startsWith('--redis-password='))?.slice('--redis-password='.length);
  const oldRedis = fs.existsSync(ENV_FILE) ? /^REDIS_PASSWORD=(.+)$/m.exec(fs.readFileSync(ENV_FILE, 'utf8'))?.[1]?.trim() : '';
  const redisPassword = givenRedis || oldRedis || demoRedisPassword(ip1, ip2, ip3);
  // 1 máy: cổng CSDL / Redis / RabbitMQ / pg-router chỉ mở trên 127.0.0.1 (các container vẫn tới được qua
  // host.docker.internal) -> người cùng Wi-Fi quán cà phê không chạm được CSDL. Web (3000/3100/8090) vẫn mở cho điện thoại.
  const bindIp = ip1 === REHEARSAL_HOST ? '127.0.0.1' : '0.0.0.0';
  // Erlang cookie: ai biết cookie là chạy được lệnh tuỳ ý trên nút RabbitMQ -> không để trong git. Cụm mới: sinh ngẫu
  // nhiên. cluster.env cũ chưa có: KHÔNG tự thêm (đổi cookie trên cụm đang chạy làm 3 nút không ghép cụm được nữa).
  const oldCookie = fs.existsSync(ENV_FILE) ? /^RABBITMQ_ERLANG_COOKIE=(.+)$/m.exec(fs.readFileSync(ENV_FILE, 'utf8'))?.[1]?.trim() : '';
  const cookie = oldCookie || (fs.existsSync(ENV_FILE) ? '' : crypto.randomBytes(24).toString('hex'));
  // Mật khẩu tài khoản CSDL riêng của từng dịch vụ: giữ giá trị cũ, chưa có thì sinh ngẫu nhiên (an toàn cả với cụm đang
  // chạy: entrypoint CSDL đặt lại mật khẩu vai trò theo APP_ROLES mỗi 30 s khi là Primary).
  const oldOf = (k) => (fs.existsSync(ENV_FILE) ? new RegExp(`^${k}=(.+)$`, 'm').exec(fs.readFileSync(ENV_FILE, 'utf8'))?.[1]?.trim() : '') || crypto.randomBytes(12).toString('hex');
  const dbPw = Object.fromEntries(['INVENTORY_DB_PASSWORD', 'BOOKING_DB_PASSWORD', 'NOTIFY_DB_PASSWORD'].map((k) => [k, oldOf(k)]));
  fs.writeFileSync(ENV_FILE, `# IP LAN của 3 máy — phải GIỐNG NHAU trên cả ba máy\nNODE1_IP=${ip1}\nNODE2_IP=${ip2}\nNODE3_IP=${ip3}\nLOCK_STRATEGY=pessimistic\nADMIN_TOKEN=${adminToken}\nREDIS_PASSWORD=${redisPassword}\nBIND_IP=${bindIp}\n${cookie ? `RABBITMQ_ERLANG_COOKIE=${cookie}\n` : ''}${Object.entries(dbPw).map(([k, v]) => `${k}=${v}\n`).join('')}`);
  console.log(`Đã ghi ${ENV_FILE}: máy 1=${ip1} máy 2=${ip2} Node 3=${ip3}${ip1 === ip2 && ip2 === ip3 ? '  (chế độ 1 laptop: các nút gọi nhau qua host.docker.internal, không phụ thuộc Wi-Fi)' : ''}`);
} else if (cmd === 'up') {
  const env = readEnv();
  // Kiểm tra trước (RAM cho Docker, cổng bị chiếm / bị Windows giữ, IP đổi): hỏng giữa chừng tệ hơn dừng ngay từ đầu
  if (!args.includes('--skip-checks') && ctl('doctor', '--quick') === 2) {
    console.error('\nDừng: sửa các lỗi ở trên rồi chạy lại (hoặc thêm --skip-checks nếu chắc chắn).');
    process.exit(2);
  }
  // Kho sao lưu pgBackRest (volume ngoài, dùng chung giữa các project node1/node2 khi tập dượt trên 1 máy)
  if (spawnSync('docker', ['volume', 'inspect', 'moviebook-backup'], { stdio: 'ignore' }).status !== 0) run(['volume', 'create', 'moviebook-backup']);
  if (rehearsal(env) && spawnSync('docker', ['network', 'inspect', 'moviebook-lan'], { stdio: 'ignore' }).status !== 0) {
    run(['network', 'create', 'moviebook-lan']);
  }
  const list = nodes(args[0]);
  for (const n of list) {
    await composeUp(env, n, args.includes('--no-build') ? [] : ['--build']);
    // Gateway thêm (profile scale) không tự lên theo `up`: bật theo GW_PER_NODE trong cluster.env
    if ((n === '1' || n === '2') && Number(env.GW_PER_NODE) > 1) compose(env, n, 'up', '-d', '--no-deps', '--no-build', ...gwExtras(2, Number(env.GW_PER_NODE)));
    if (list.length > 1 && GATE[n]) await waitHealthy(GATE[n]);
  }
  // Sau nút cuối cùng của lượt này: lúc đó RabbitMQ đã đủ đa số để chạy hẳn
  await applyRabbitPolicy([`rabbitmq-node${list[list.length - 1]}`, ...RABBITS], list.length > 1 ? 40 : 10);
  // Dựng cả cụm trên 1 máy: chờ tới khi mọi thành phần đúng vai trò rồi in trạng thái
  if (list.length > 1) process.exit(ctl('status', '--wait=300'));
  console.log('\nXem trạng thái cả cụm: node deploy/clusterctl.mjs status   (theo dõi liên tục: watch)');
} else if (cmd === 'down') {
  const env = readEnv();
  for (const n of nodes(args[0]).reverse()) compose(env, n, '--profile', 'scale', 'down', ...(args.includes('--wipe') ? ['-v'] : []));
  // Xoá sạch cả 2 máy dữ liệu = CSDL mới hoàn toàn (system identifier khác) -> bản sao lưu cũ không còn khớp, xoá theo
  const wiped = nodes(args[0]);
  if (args.includes('--wipe') && wiped.includes('1') && wiped.includes('2')) {
    // Docker Desktop có thể chưa nhả volume ngay sau `down` -> thử lại vài lần, và nói rõ nếu không xoá được
    let removed = spawnSync('docker', ['volume', 'inspect', 'moviebook-backup'], { stdio: 'ignore' }).status !== 0;
    for (let i = 0; i < 10 && !removed; i++) {
      removed = spawnSync('docker', ['volume', 'rm', 'moviebook-backup'], { stdio: 'ignore' }).status === 0;
      if (!removed) await new Promise((r) => setTimeout(r, 2000));
    }
    console.log(removed
      ? 'Đã xoá kho sao lưu moviebook-backup (thuộc về cụm CSDL vừa xoá).'
      : '⚠ Chưa xoá được kho sao lưu moviebook-backup (còn container dùng?). Xoá tay: docker volume rm moviebook-backup — nếu không, `backup` sẽ báo stanza không khớp.');
  }
} else if (cmd === 'failback') {
  // Switchover có kiểm soát: chờ Standby máy 1 bắt kịp WAL -> thăng cấp (timeline mới cao hơn)
  // -> watchdog fencing trên máy 2 thấy Primary timeline cao hơn -> tự hạ cấp, pg_rewind, theo máy 1.
  const env = readEnv();
  const sql = (ct, q) => spawnSync('docker', ['exec', '-u', 'postgres', ct, 'psql', '-tAc', q], { encoding: 'utf8' }).stdout.trim();
  for (const ct of ['pg-inv-node1', 'pg-book-node1']) {
    // CSDL có thể đang khởi động lại (vừa rejoin): chờ tới khi trả lời được t/f rồi mới quyết định
    let inRecovery = '';
    for (let i = 0; i < 60 && !['t', 'f'].includes(inRecovery); i++) {
      inRecovery = sql(ct, 'select pg_is_in_recovery()');
      if (!['t', 'f'].includes(inRecovery)) await new Promise((r) => setTimeout(r, 1000));
    }
    if (inRecovery !== 't') { console.log(`${ct}: ${inRecovery === 'f' ? 'đã là PRIMARY' : 'KHÔNG TRẢ LỜI'}`); continue; }
    // Chuyển giao KHÔNG mất lần ghi nào: (1) Primary cũ (máy 2) chuyển sang chỉ đọc và cắt các phiên ghi đang mở,
    // (2) chờ bản sao máy 1 phát lại tới ĐÚNG vị trí WAL cuối của Primary cũ, (3) mới thăng cấp. Trước đây thăng cấp
    // ngay khi bản sao "bắt kịp" trong lúc Primary cũ vẫn nhận ghi tới khi fencing chạy (~3 s) -> lần ghi đó bị tua mất.
    const old = ct.replace('node1', 'node2');
    sql(old, "ALTER SYSTEM SET default_transaction_read_only = on");
    sql(old, 'select pg_reload_conf()');
    sql(old, "select count(pg_terminate_backend(pid)) from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid() and usename not in ('postgres','repmgr')");
    const target = sql(old, 'select pg_current_wal_lsn()');
    let caught = false;
    for (let i = 0; i < 60 && !(caught = target && sql(ct, `select pg_last_wal_replay_lsn() >= '${target}'::pg_lsn`) === 't'); i++) await new Promise((r) => setTimeout(r, 500));
    if (!caught) {
      // Không bắt kịp trong 30 s: trả quyền ghi cho máy 2, không chuyển giao (an toàn hơn mất dữ liệu)
      sql(old, 'ALTER SYSTEM RESET default_transaction_read_only'); sql(old, 'select pg_reload_conf()');
      console.log(`${ct}: bản sao chưa bắt kịp ${target || '?'} sau 30 s -> HUỶ chuyển giao, máy 2 vẫn là Primary`);
      continue;
    }
    console.log(`${ct}: thăng cấp -> ${sql(ct, 'select pg_promote(true, 30)') === 't' ? 'PRIMARY' : 'LỖI'} (máy 2 chỉ đọc trong lúc chuyển, máy 1 đã bắt kịp ${target})`);
  }
  console.log('Chờ máy 2 tự hạ cấp về STANDBY…');
  for (let i = 0; i < 60; i++) {
    const rs = await getJson(`http://${local(env.NODE1_IP)}:8008/status`);
    if (rs.routes?.every((r) => r.primary?.startsWith(`${env.NODE1_IP}:550`) && r.backends[1].state === 'standby')) {
      // Máy 2 đã đăng ký lại là standby -> giờ mới ghi nhận máy 1 là primary trong metadata repmgr
      for (const ct of ['pg-inv-node1', 'pg-book-node1']) {
        spawnSync('docker', ['exec', '-u', 'postgres', ct, 'repmgr', '-f', '/etc/repmgr.conf', 'primary', 'register', '--force'], { stdio: 'ignore' });
      }
      console.log('Xong: Primary ở máy 1, Standby ở máy 2.');
      process.exit(0);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log('Máy 2 chưa về Standby sau 2 phút — kiểm tra: node deploy/cluster.mjs status');
  process.exit(1);
} else if (cmd === 'backup' || cmd === 'restore-drill') {
  // backup [inventory|booking|all] [--type=full|diff|incr] : sao lưu từ CSDL chính hiện tại (chạy trên máy đang giữ nó)
  // backup info                                            : liệt kê các bản sao lưu + khoảng WAL đã lưu
  // restore-drill [booking|inventory] [--to="2026-12-15 10:30:00+07"] : khôi phục vào container tạm, đếm và so với cụm thật
  const STANZAS = { inventory: ['pg-inv-node1', 'pg-inv-node2'], booking: ['pg-book-node1', 'pg-book-node2'] };
  const DBS = { inventory: 'inventory_db', booking: 'booking_db' };
  const sh = (argv) => spawnSync('docker', argv, { encoding: 'utf8' });
  const primaryOf = (stanza) => STANZAS[stanza].find((c) => sh(['exec', c, 'psql', '-U', 'postgres', '-tAc', 'select pg_is_in_recovery()']).stdout?.trim() === 'f');
  const pick = args.find((a) => STANZAS[a]);
  const flag = (k) => args.find((a) => a.startsWith(`--${k}=`))?.split('=').slice(1).join('=');
  const pgb = (ct, ...rest) => spawnSync('docker', ['exec', '-u', 'postgres', ct, 'pgbackrest', ...rest], { encoding: 'utf8' });

  if (cmd === 'backup' && args[0] === 'info') {
    const ct = Object.values(STANZAS).flat().find((c) => sh(['exec', c, 'true']).status === 0);
    if (!ct) { console.error('Không có container CSDL nào chạy trên máy này.'); process.exit(1); }
    const r = pgb(ct, 'info');
    process.stdout.write(r.stdout || r.stderr);
  } else if (cmd === 'backup') {
    const type = flag('type') || 'full';
    for (const stanza of pick ? [pick] : Object.keys(STANZAS)) {
      const ct = primaryOf(stanza);
      if (!ct) { console.error(`✗ ${stanza}: CSDL chính không chạy trên máy này -> chạy lệnh trên máy đang giữ nó (clusterctl status)`); process.exitCode = 1; continue; }
      const t0 = Date.now();
      const c = pgb(ct, `--stanza=${stanza}`, 'stanza-create');
      if (c.status !== 0) { console.error(`✗ ${stanza}: stanza-create lỗi\n${c.stdout}${c.stderr}`); process.exitCode = 1; continue; }
      const b = pgb(ct, `--stanza=${stanza}`, `--type=${type}`, 'backup');
      if (b.status !== 0) { console.error(`✗ ${stanza}: sao lưu lỗi\n${b.stdout}${b.stderr}`); process.exitCode = 1; continue; }
      const info = JSON.parse(pgb(ct, `--stanza=${stanza}`, 'info', '--output=json').stdout || '[]')[0];
      const last = info?.backup?.at(-1);
      console.log(`✓ ${stanza}: sao lưu ${type} từ ${ct} xong sau ${((Date.now() - t0) / 1000).toFixed(1)} s` +
        (last ? ` · ${last.label} · ${(last.info.size / 1048576).toFixed(1)} MB -> ${(last.info.repository.delta / 1048576).toFixed(1)} MB trong kho · ${info.backup.length} bản` : ''));
    }
  } else {
    const stanza = pick || 'booking';
    const image = 'movie-booking/pg-repmgr:15';
    const target = flag('to') || '';
    const name = `moviebook-restore-drill-${stanza}`;
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    console.log(`Diễn tập khôi phục ${stanza}${target ? ` về thời điểm ${target}` : ' (bản sao lưu mới nhất + toàn bộ WAL đã lưu)'} trong container tạm ${name}…`);
    const t0 = Date.now();
    const r = spawnSync('docker', ['run', '--rm', '--name', name, '-v', 'moviebook-backup:/backup:ro', '--entrypoint', '/usr/local/bin/restore-drill.sh', image, stanza, ...(target ? [target] : [])], { encoding: 'utf8' });
    const line = (r.stdout || '').trim().split('\n').filter((l) => l.startsWith('{')).pop();
    if (r.status !== 0 || !line) { console.error(`✗ Khôi phục lỗi:\n${r.stdout}${r.stderr}`); process.exit(1); }
    const res = JSON.parse(line);
    console.log(`✓ Khôi phục xong: chép dữ liệu ${res.restoreSeconds.toFixed(1)} s + phát lại WAL / khởi động ${res.startSeconds.toFixed(1)} s · tổng ${((Date.now() - t0) / 1000).toFixed(1)} s (gồm dựng container)`);
    if (res.recoveredTo) console.log(`  giao dịch cuối cùng được khôi phục: ${res.recoveredTo}`);
    console.log(`  bản khôi phục : ${JSON.stringify(res.counts)}`);
    const live = primaryOf(stanza);
    if (live) {
      const sql = stanza === 'booking'
        ? "select json_build_object('bookings_confirmed',(select count(*) from bookings where status='CONFIRMED'),'bookings',(select count(*) from bookings),'outbox',(select count(*) from outbox_events),'last_booking_at',(select max(created_at) from bookings))"
        : "select json_build_object('seats_booked',(select count(*) from seats where status='booked'),'seats',(select count(*) from seats),'showtimes',(select count(*) from showtimes))";
      const now = sh(['exec', live, 'psql', '-U', 'postgres', '-d', DBS[stanza], '-tAc', sql]).stdout.trim();
      console.log(`  cụm đang chạy : ${now}`);
      const a = JSON.parse(now), b = res.counts;
      const key = stanza === 'booking' ? 'bookings_confirmed' : 'seats_booked';
      if (!target) console.log(a[key] === b[key] ? `  => khớp ${key} = ${a[key]}: bản sao lưu + WAL đủ để dựng lại dữ liệu` : `  => lệch ${key}: ${b[key]} so với ${a[key]} (đơn phát sinh sau lần chốt WAL cuối — tối đa ~archive_timeout 60 s)`);
    }
  }
} else if (cmd === 'obs') {
  // Prometheus + Grafana (deploy/obs), chạy trên máy 2. Đích thu số liệu sinh từ NODE1_IP / NODE2_IP của cluster.env.
  const env = readEnv();
  const obsArgs = ['compose', '-f', path.join(DIR, 'obs', 'docker-compose.yml'), '--env-file', ENV_FILE];
  if (args[0] === 'off') {
    run([...obsArgs, 'down', ...(args.includes('--wipe') ? ['-v'] : [])]);
  } else if (args[0] === 'on') {
    const t = path.join(DIR, 'obs', 'targets');
    fs.mkdirSync(t, { recursive: true });
    const group = (node, port) => ({ targets: [`${env[`NODE${node}_IP`]}:${port}`], labels: { node: `node${node}` } });
    writeGatewayTargets(env);
    fs.writeFileSync(path.join(t, 'pg-router.json'), JSON.stringify([group(1, 8008), group(2, 8018)], null, 2));
    // postgres-exporter: tài khoản riêng "monitor" (chỉ quyền pg_monitor), tạo trên CSDL chính -> nhân bản sang bản sao
    const monitorPw = env.MONITOR_DB_PASSWORD || crypto.randomBytes(12).toString('hex');
    if (!env.MONITOR_DB_PASSWORD) fs.appendFileSync(ENV_FILE, `MONITOR_DB_PASSWORD=${monitorPw}\n`);
    const dbs = [['inventory_db', 'pg-inv'], ['booking_db', 'pg-book']];
    for (const [db, prefix] of dbs) {
      const primary = [`${prefix}-node1`, `${prefix}-node2`].find((ct) =>
        spawnSync('docker', ['exec', ct, 'psql', '-U', 'postgres', '-tAc', 'select not pg_is_in_recovery()'], { encoding: 'utf8' }).stdout?.trim() === 't');
      if (!primary) { console.log(`⚠ Không thấy CSDL chính ${db} trên máy này: postgres-exporter sẽ chưa đọc được ${db}`); continue; }
      const sql = `DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'monitor') THEN CREATE ROLE monitor LOGIN PASSWORD '${monitorPw}';
        ELSE ALTER ROLE monitor LOGIN PASSWORD '${monitorPw}'; END IF; END $$;
        GRANT pg_monitor TO monitor; GRANT CONNECT ON DATABASE ${db} TO monitor;`;
      const r = spawnSync('docker', ['exec', '-i', primary, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q'], { input: sql, encoding: 'utf8' });
      console.log(`${r.status === 0 ? '✔' : '✘'} tài khoản monitor trên ${db} (CSDL chính: ${primary})${r.status === 0 ? '' : ' — ' + r.stderr.trim()}`);
    }
    fs.mkdirSync(path.join(DIR, 'obs', 'generated'), { recursive: true });
    fs.writeFileSync(path.join(DIR, 'obs', 'generated', 'postgres_exporter.yml'),
      `auth_modules:\n  monitor:\n    type: userpass\n    userpass: { username: monitor, password: "${monitorPw}" }\n    options: { sslmode: disable }\n`);
    fs.writeFileSync(path.join(t, 'postgres.json'), JSON.stringify(dbs.flatMap(([db, prefix]) => [1, 2].map((n) =>
      ({ targets: [`${prefix}-node${n}:5432/${db}`], labels: { node: `node${n}`, db } }))), null, 2));
    run([...obsArgs, 'up', '-d', '--remove-orphans']);
    const host = rehearsal(env) ? 'localhost' : env.NODE2_IP;
    console.log(`\nGrafana   : http://${host}:3300  (xem không cần đăng nhập; sửa: admin / ADMIN_TOKEN trong cluster.env)`);
    console.log(`Prometheus: http://${host}:9090/targets  (12 đích phải UP: 2 gateway, 2 pg-router, 4 CSDL, Redis, 3 RabbitMQ)`);
    console.log(`Cảnh báo  : http://${host}:9093  (Alertmanager) · email cảnh báo tới Mailpit http://${rehearsal(env) ? 'localhost' : env.NODE3_IP}:8025`);
  } else {
    console.error('Dùng: node deploy/cluster.mjs obs on | off [--wipe]');
    process.exit(1);
  }
} else if (cmd === 'trace') {
  // Trace phân tán chỉ bật lúc demo (tốn ~250 MB RAM cho Jaeger + chút CPU mỗi yêu cầu). Biến TRACING trong cluster.env
  // được đọc lúc tạo container -> phải tạo lại các dịch vụ; làm LẦN LƯỢT máy 2 rồi máy 1 để lúc nào cũng còn một máy bán vé.
  const mode = args[0];
  if (!['on', 'off'].includes(mode)) { console.error('Dùng: node deploy/cluster.mjs trace on|off'); process.exit(1); }
  const env = readEnv();
  const text = fs.readFileSync(ENV_FILE, 'utf8');
  fs.writeFileSync(ENV_FILE, /^TRACING=.*$/m.test(text) ? text.replace(/^TRACING=.*$/m, `TRACING=${mode}`) : `${text.replace(/\n?$/, '\n')}TRACING=${mode}\n`);
  const obsArgs = ['compose', '-f', path.join(DIR, 'obs', 'docker-compose.yml'), '--env-file', ENV_FILE, '--profile', 'trace'];
  if (mode === 'on') run([...obsArgs, 'up', '-d', 'jaeger']);
  const apps = ['inventory-service', 'booking-service', 'notification-service', 'api-gateway'];
  for (const node of ['2', '1']) {
    const gw = `http://${local(env[`NODE${node}_IP`])}:${node === '1' ? 3000 : 3100}/health/ready`;
    if (spawnSync('docker', ['inspect', `gateway-node${node}`], { stdio: 'ignore' }).status !== 0) continue; // máy này không chạy node đó
    console.log(`\n— Máy ${node}: tạo lại ${apps.join(', ')} với TRACING=${mode}`);
    run([...composeArgs(env, node), 'up', '-d', '--no-deps', '--force-recreate', ...apps]);
    await waitHealthy([`inventory-node${node}`, `node${node}-booking-service-1`]);
    for (let i = 0; i < 40; i++) { if ((await fetch(gw).catch(() => null))?.ok) break; await new Promise((r) => setTimeout(r, 1500)); }
  }
  if (mode === 'off') run([...obsArgs, 'rm', '-sf', 'jaeger']);
  const host = rehearsal(env) ? 'localhost' : env.NODE2_IP;
  console.log(mode === 'on'
    ? `\nTrace: BẬT. Đặt một vé rồi mở Jaeger http://${host}:16686 -> Service "api-gateway" -> Find Traces.`
    : '\nTrace: TẮT (đã gỡ Jaeger, dịch vụ không nạp thư viện trace).');
} else if (cmd === 'load') {
  // Đo sức chịu giữ ghế bằng k6 (deploy/test/load.k6.js), chạy trong Docker. Tuỳ chọn: --rates=10,20,40 --step=20
  const opt = (k) => args.find((a) => a.startsWith(`--${k}=`))?.split('=')[1];
  const out = path.join(DIR, 'test', 'out');
  fs.mkdirSync(out, { recursive: true });
  const r = spawnSync('docker', ['run', '--rm', '--add-host', 'host.docker.internal:host-gateway',
    '-v', `${path.join(DIR, 'test')}:/scripts:ro`, '-v', `${out}:/out`,
    '-e', `RATES=${opt('rates') || '10,20,40,60,80'}`, '-e', `STEP_S=${opt('step') || 20}`,
    'grafana/k6:0.54.0', 'run', '--quiet', '--no-color', '/scripts/load.k6.js'], { stdio: 'inherit' });
  console.log(`Kết quả máy đọc được: ${path.join(out, 'load-summary.json')}`);
  process.exit(r.status ?? 1);
} else if (cmd === 'queue') {
  // Phòng chờ ảo cho một suất: queue on <suất> | queue off <suất> | queue (xem các hàng đang mở)
  const env = readEnv();
  const [mode, sid] = args.filter((a) => !a.startsWith('--'));
  const gw = `http://${env.NODE1_IP === REHEARSAL_HOST ? '127.0.0.1' : env.NODE1_IP}:3000`;
  const headers = { 'content-type': 'application/json', 'x-admin-token': env.ADMIN_TOKEN || '' };
  // Giờ mở bán: --in=<giây từ bây giờ> hoặc --at=HH:MM[:SS] (giờ máy này, hôm nay; đã qua thì là ngày mai)
  const inS = Number(args.find((a) => a.startsWith('--in='))?.split('=')[1] || 0);
  const at = args.find((a) => a.startsWith('--at='))?.split('=')[1];
  let opensAt = '';
  if (at) {
    const [h, m, sec = 0] = at.split(':').map(Number);
    const d = new Date(); d.setHours(h, m, sec, 0);
    if (Number.isNaN(d.getTime())) { console.error(`--at không hợp lệ: ${at} (dạng 20:00 hoặc 20:00:30)`); process.exit(1); }
    if (d <= new Date()) d.setDate(d.getDate() + 1);
    opensAt = d.toISOString();
  } else if (inS > 0) opensAt = new Date(Date.now() + inS * 1000).toISOString();
  const r = mode === 'on' || mode === 'off'
    ? await fetch(`${gw}/admin/queue/${encodeURIComponent(sid || '')}`, { method: 'POST', headers, body: JSON.stringify({ active: mode === 'on', opensAt }) })
    : await fetch(`${gw}/admin/queue`, { headers });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { console.error(`Lỗi ${r.status}: ${data.message || JSON.stringify(data)}`); process.exit(1); }
  if (mode === 'on' || mode === 'off') {
    console.log(`Phòng chờ suất ${sid}: ${data.active ? `BẬT (lần mở bán thứ ${data.epoch}) — khách mở suất này sẽ vào hàng` : 'TẮT'}`);
    if (data.active && data.opensAt) console.log(`  Mở bán lúc ${new Date(data.opensAt).toLocaleString('vi-VN')}: trước giờ đó khách nhận số thứ tự nhưng chưa ai được chọn ghế.`);
  }
  else {
    if (!data.queues?.length) console.log('Không suất nào đang bật phòng chờ. Bật: node deploy/cluster.mjs queue on <mã suất>');
    for (const q of data.queues || []) {
      const when = q.opensInSeconds > 0 ? ` · mở bán sau ${q.opensInSeconds} s` : '';
      const seats = q.availableSeats == null ? '' : q.soldOut ? ' · HẾT GHẾ TRỐNG (người trong hàng đã được báo)' : ` · còn ${q.availableSeats} ghế`;
      console.log(`  suất ${q.showtimeId}: ${q.joined} người đã vào hàng, đã cho vào tới số ${q.admittedUpto}, còn chờ ${q.waiting}${when}${seats}`);
    }
    if (data.queues?.length) console.log(`  gateway máy 1 đang cho vào ${data.admitPerSecondHere} người/giây (theo chỗ trống của ngăn giữ ghế), ${data.listenersHere} khách nhận vị trí qua SSE`);
  }
} else if (cmd === 'sync') {
  // Bật/tắt commit đồng bộ khi đang chạy (demo "mất vé hay không": tắt -> isolate -> đếm vé mất; bật -> lặp lại).
  // Chỉ đổi /tmp/sync_mode trong container CSDL trên máy này; sync_guard áp trong 1 s. Khởi động lại container
  // là về giá trị SYNC_COMMIT trong cluster.env (mặc định on).
  const mode = args[1];
  if (!['on', 'off'].includes(mode)) { console.log('Dùng: node deploy/cluster.mjs sync on|off'); process.exit(1); }
  const cts = ['pg-inv-node1', 'pg-book-node1', 'pg-inv-node2', 'pg-book-node2'];
  for (const ct of cts) {
    const r = spawnSync('docker', ['exec', ct, 'sh', '-c', `echo ${mode} > /tmp/sync_mode`], { encoding: 'utf8' });
    console.log(`${r.status === 0 ? '✔' : '·'} ${ct}${r.status === 0 ? '' : ' (không có trên máy này)'}`);
  }
  console.log(mode === 'on' ? 'Commit đồng bộ: BẬT (vé đã báo thành công không mất khi Primary bị cô lập).' : 'Commit đồng bộ: TẮT (nhanh hơn, nhưng Primary bị cô lập vẫn báo thành công những vé sẽ mất).');
} else if (cmd === 'isolate' || cmd === 'heal') {
  // Cô lập máy 1 khỏi máy 2 và Node 3 (như rút dây mạng máy 1), rồi nối lại.
  // Trên 1 laptop: chặn các cổng CSDL giữa nhóm container máy 1 và phần còn lại bằng iptables.
  // Web, Redis, RabbitMQ không bị chặn — chỉ đường CSDL, nơi quyết định "ai là chủ".
  //   isolate            cắt mạng, giữ cắt (gắn lại luật nếu container khởi động lại) tới khi bấm Enter -> tự nối lại
  //   isolate --seconds=N  như trên nhưng tự nối lại sau N giây
  //   heal               nối lại (dùng khi lệnh isolate bị tắt ngang)
  const env = readEnv();
  if (!rehearsal(env)) {
    console.log(cmd === 'isolate' ? 'Chạy thật trên 3 máy: tắt Wi-Fi của máy 1.' : 'Chạy thật trên 3 máy: bật lại Wi-Fi của máy 1.');
    process.exit(0);
  }
  const ip = env.NODE1_IP;
  const RULES = [
    // máy 1 không tới được máy 2 / Node 3
    [['pg-inv-node1', 'pg-book-node1', 'pg-router-node1'], [5511, 5512, 5503, 5504]],
    // máy 2 / Node 3 không tới được máy 1
    [['pg-inv-node2', 'pg-book-node2', 'pg-router-node2', 'pg-inv-witness', 'pg-book-witness'], [5501, 5502]],
  ];
  // Chạy song song, không chặn tiến trình (mỗi lệnh docker exec trên Windows mất ~1 s)
  const exec = (ct, script) => new Promise((done) => execFile('docker', ['exec', ct, 'sh', '-c', script], () => done()));
  // Đường dữ liệu đi thẳng (ROUTE_DIAL trong rehearsal.yml): pg-router gọi CSDL máy kia qua mạng Docker chung
  // moviebook-lan, KHÔNG qua cổng máy chủ -> phải chặn cả theo IP container, nếu không router máy 2 vẫn ghi vào
  // CSDL chính máy 1 "đã bị cô lập" (đúng các vé sẽ mất khi pg_rewind). Lỗi này lộ ra khi tự rà lại ROUTE_DIAL.
  const lanIp = (ct) => new Promise((done) => execFile('docker', ['inspect', '-f', '{{with index .NetworkSettings.Networks "moviebook-lan"}}{{.IPAddress}}{{end}}', ct],
    (err, out) => done(err ? '' : String(out).trim())));
  const [inv1, book1, inv2, book2] = await Promise.all(['pg-inv-node1', 'pg-book-node1', 'pg-inv-node2', 'pg-book-node2'].map(lanIp));
  const DIRECT = [['pg-router-node1', [inv2, book2]], ['pg-router-node2', [inv1, book1]]];
  const rule = (r) => `(iptables -C ${r} 2>/dev/null || iptables -A ${r})`;
  const cut = () => Promise.all([
    ...RULES.flatMap(([cts, ports]) => cts.map((ct) =>
      // -C: luật đã có thì thôi -> chạy lại bao nhiêu lần cũng được (container vừa khởi động lại thì gắn lại ngay)
      exec(ct, ports.map((p) => rule(`OUTPUT -p tcp -d ${ip} --dport ${p} -j DROP`)).join(' && ')))),
    ...DIRECT.filter(([, ips]) => ips.some(Boolean)).map(([ct, ips]) => exec(ct, ips.filter(Boolean).map((x) => rule(`OUTPUT -d ${x} -j DROP`)).join(' && '))),
  ]);
  const heal = async () => {
    await Promise.all(RULES.flatMap(([cts]) => cts.map((ct) => exec(ct, 'iptables -F OUTPUT'))));
    console.log('\nĐã nối lại mạng máy 1. Khoảng 40 giây sau máy 1 tự về "Dự phòng"; sau đó chạy: node deploy/cluster.mjs failback');
  };
  if (cmd === 'heal') { await heal(); process.exit(0); }

  // Kịch bản chỉ có ý nghĩa khi máy 1 đang giữ CSDL chính
  const before = await getJson(`http://${local(env.NODE1_IP)}:8008/status`);
  const m1Primary = before.routes?.every((r) => r.backends[0]?.state === 'primary' && r.primary === r.backends[0].addr);
  if (!m1Primary && !args.includes('--force')) {
    console.log('CSDL chính hiện KHÔNG ở máy 1 -> cắt mạng máy 1 sẽ không thấy gì.');
    console.log('Chạy trước: node deploy/cluster.mjs failback   (chờ ~30 giây), rồi chạy lại isolate.');
    process.exit(1);
  }
  await cut();
  console.log('Đã cắt mạng máy 1 (máy 1 không thấy máy 2 và Node 3).');
  const secs = Number(args.find((a) => a.startsWith('--seconds='))?.split('=')[1] || 0);
  const t0 = Date.now();
  let done = false;
  const finish = async () => { if (done) return; done = true; await heal(); process.exit(0); };
  process.on('SIGINT', finish);
  if (process.stdin.isTTY) {
    console.log('Đang giữ máy 1 bị cô lập. Bấm Enter để NỐI LẠI mạng.\n');
    process.stdin.setEncoding('utf8');
    process.stdin.once('data', finish);
  } else if (!secs) {
    console.log('(không có bàn phím) Nối lại bằng: node deploy/cluster.mjs heal');
    process.exit(0);
  }
  const role = (rs, i) => (rs.routes ? rs.routes.map((r) => r.backends[i]?.state).join('/') : '?');
  const tick = async () => {
    if (done) return;
    const [, r1, r2] = await Promise.all([cut(),getJson(`http://${local(env.NODE1_IP)}:8008/status`), getJson(`http://${local(env.NODE2_IP)}:8018/status`)]);
    const q1 = r1.routes?.[0]?.quorum;
    const line = `  ${String(Math.round((Date.now() - t0) / 1000)).padStart(3)} s · máy 1: CSDL ${role(r1, 0)}, ${q1 ? (q1.ok ? 'được ghi' : 'CHẶN GHI') + ` (thấy ${q1.visible}/${q1.total})` : '?'} · máy 2: CSDL ${role(r2, 1)}`;
    process.stdout.write('\r' + line.padEnd(100));
    if (secs && Date.now() - t0 >= secs * 1000) return finish();
    setTimeout(tick, 1500);
  };
  tick();
} else if (cmd === 'scale') {
  // Mở rộng ngang booking-service: Nginx booking-lb phân giải DNS 2 s/lần nên tự thấy bản mới, không cần khởi động lại
  const env = readEnv();
  const n = Number(args[0]);
  if (!Number.isInteger(n) || n < 1 || n > 4) { console.error('Cách dùng: node deploy/cluster.mjs scale <1..4> [1|2|all]'); process.exit(1); }
  const which = args[1] || (rehearsal(env) ? 'all' : '');
  const list = which === 'all' ? ['1', '2'] : ['1', '2'].includes(which) ? [which] : (console.error('Chọn máy: 1, 2 hoặc all'), process.exit(1));
  for (const node of list) compose(env, node, 'up', '-d', '--no-build', '--no-recreate', '--scale', `booking-service=${n}`, 'booking-service');
  console.log(`Đã đặt ${n} bản booking-service trên máy ${list.join(', ')}. Kiểm tra: trang quản trị → Thí nghiệm → Tải đặt vé song song (cột "Bản booking-service").`);
} else if (cmd === 'scale-gateway') {
  // Mở rộng ngang cổng vào: N gateway mỗi máy. Bộ cân bằng tải (Node 3) chia theo "ít kết nối dở nhất" và tự loại bản chết.
  // Thứ tự an toàn: tăng -> dựng gateway mới (máy 2 trước, máy 1 sau) rồi mới nạp lại LB; giảm -> nạp LB trước rồi mới tắt bớt.
  const env = readEnv();
  const n = Number(args[0]);
  if (!Number.isInteger(n) || n < 1 || n > MAX_GW) { console.error(`Cách dùng: node deploy/cluster.mjs scale-gateway <1..${MAX_GW}> [1|2|3|all]`); process.exit(1); }
  const which = args[1] || (rehearsal(env) ? 'all' : '');
  const list = which === 'all' ? ['2', '1', '3'] : ['1', '2', '3'].includes(which) ? [which] : (console.error('Chọn máy: 1, 2, 3 (bộ cân bằng tải) hoặc all'), process.exit(1));
  const before = Number(env.GW_PER_NODE);
  setEnvKey('GW_PER_NODE', n);
  env.GW_PER_NODE = String(n);
  applyGatewayEnv(env);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const reloadLb = async () => {
    for (const svc of ['frontend-lb-b', 'frontend-lb']) { compose(env, '3', 'up', '-d', '--no-deps', '--force-recreate', svc); await sleep(1500); }
    console.log(`✔ Bộ cân bằng tải đã nạp ${2 * n} gateway (${n} mỗi máy)`);
  };
  const waitGateways = async (node) => {
    for (let i = 0; i < n; i++) {
      const url = `http://${local(env[`NODE${node}_IP`])}:${(node === '1' ? 3000 : 3100) + i}/health`;
      let ok = false;
      for (let t = 0; t < 45 && !ok; t++) {
        ok = await fetch(url, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok).catch(() => false);
        if (!ok) await sleep(2000);
      }
      console.log(`${ok ? '✔' : '✘'} gateway máy ${node} #${i + 1} (${url})`);
    }
  };
  if (n < before && list.includes('3')) await reloadLb();
  for (const node of list.filter((x) => x !== '3')) {
    // rm -s không kèm tên dịch vụ sẽ dừng CẢ máy -> chỉ gọi khi có bản thừa để tắt
    if (n < MAX_GW) compose(env, node, 'rm', '-sf', ...gwExtras(n + 1, MAX_GW));
    compose(env, node, 'up', '-d', '--no-deps', '--no-build', 'api-gateway', ...gwExtras(2, n));
    await waitGateways(node);
  }
  if (n >= before && list.includes('3')) await reloadLb();
  if (fs.existsSync(path.join(DIR, 'obs', 'targets'))) { writeGatewayTargets(env); console.log('✔ Prometheus: đã cập nhật danh sách đích gateway'); }
  console.log(`Xong: ${n} gateway mỗi máy. Xem: trang quản trị → Bản đồ cụm. Đo phân tán tải: node deploy/test/spread.mjs`);
} else if (cmd === 'lb-rate') {
  const env = readEnv();
  const r = Number(args[0]);
  if (!Number.isInteger(r) || r < 10 || r > 1_000_000) { console.error('Cách dùng: node deploy/cluster.mjs lb-rate <10..1000000>   (yêu cầu/giây cho MỖI IP; mặc định 200)'); process.exit(1); }
  setEnvKey('API_RATE', r);
  process.env.API_RATE = String(r);
  for (const svc of ['frontend-lb-b', 'frontend-lb']) { compose(env, '3', 'up', '-d', '--no-deps', '--force-recreate', svc); await new Promise((res) => setTimeout(res, 1500)); }
  console.log(`Giới hạn mỗi IP: ${r} yêu cầu/giây trên cả 2 bộ cân bằng tải (:8090, :8091).${r > 200 ? ' Nhớ đặt lại 200 sau khi đo: node deploy/cluster.mjs lb-rate 200' : ''}`);
} else if (cmd === 'policy') {
  process.exit((await applyRabbitPolicy()) ? 0 : 1);
} else if (cmd === 'status' || cmd === 'doctor') {
  process.exit(ctl(cmd, ...args));
} else {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).join('\n'));
}
