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
//   node deploy/cluster.mjs isolate                             (1 laptop) cắt mạng máy 1, bấm Enter để nối lại; heal: nối lại thủ công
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

export function readEnv() {
  if (!fs.existsSync(ENV_FILE)) throw new Error('Chưa có deploy/cluster.env -> chạy: node deploy/cluster.mjs init <IP_MAY1> <IP_MAY2> <IP_NODE3>');
  const env = Object.fromEntries(fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => l.split('=').map((x) => x.trim())));
  if (!env.NODE3_IP) throw new Error('cluster.env thiếu NODE3_IP (bản cũ 2 máy) -> chạy lại "init" với 3 IP');
  if (!env.ADMIN_TOKEN) { // cluster.env tạo từ bản cũ: bổ sung khoá quản trị
    env.ADMIN_TOKEN = demoAdminToken(env.NODE1_IP, env.NODE2_IP, env.NODE3_IP);
    fs.appendFileSync(ENV_FILE, `ADMIN_TOKEN=${env.ADMIN_TOKEN}\n`);
  }
  return env;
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

function compose(env, node, ...rest) {
  const files = ['docker-compose.yml', rehearsal(env) ? 'rehearsal.yml' : 'lan.yml'].flatMap((f) => ['-f', path.join(DIR, `node${node}`, f)]);
  run(['compose', ...files, '--env-file', ENV_FILE, ...rest]);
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
  fs.writeFileSync(ENV_FILE, `# IP LAN của 3 máy — phải GIỐNG NHAU trên cả ba máy\nNODE1_IP=${ip1}\nNODE2_IP=${ip2}\nNODE3_IP=${ip3}\nLOCK_STRATEGY=pessimistic\nADMIN_TOKEN=${adminToken}\n`);
  console.log(`Đã ghi ${ENV_FILE}: máy 1=${ip1} máy 2=${ip2} Node 3=${ip3}${ip1 === ip2 && ip2 === ip3 ? '  (chế độ 1 laptop: các nút gọi nhau qua host.docker.internal, không phụ thuộc Wi-Fi)' : ''}`);
} else if (cmd === 'up') {
  const env = readEnv();
  // Kiểm tra trước (RAM cho Docker, cổng bị chiếm / bị Windows giữ, IP đổi): hỏng giữa chừng tệ hơn dừng ngay từ đầu
  if (!args.includes('--skip-checks') && ctl('doctor', '--quick') === 2) {
    console.error('\nDừng: sửa các lỗi ở trên rồi chạy lại (hoặc thêm --skip-checks nếu chắc chắn).');
    process.exit(2);
  }
  if (rehearsal(env) && spawnSync('docker', ['network', 'inspect', 'moviebook-lan'], { stdio: 'ignore' }).status !== 0) {
    run(['network', 'create', 'moviebook-lan']);
  }
  const list = nodes(args[0]);
  for (const n of list) {
    compose(env, n, 'up', '-d', ...(args.includes('--no-build') ? [] : ['--build']));
    if (list.length > 1 && GATE[n]) await waitHealthy(GATE[n]);
  }
  // Dựng cả cụm trên 1 máy: chờ tới khi mọi thành phần đúng vai trò rồi in trạng thái
  if (list.length > 1) process.exit(ctl('status', '--wait=300'));
  console.log('\nXem trạng thái cả cụm: node deploy/clusterctl.mjs status   (theo dõi liên tục: watch)');
} else if (cmd === 'down') {
  const env = readEnv();
  for (const n of nodes(args[0]).reverse()) compose(env, n, 'down', ...(args.includes('--wipe') ? ['-v'] : []));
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
    for (let i = 0; i < 30 && sql(ct, 'select pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn()') !== 't'; i++) await new Promise((r) => setTimeout(r, 500));
    console.log(`${ct}: thăng cấp -> ${sql(ct, 'select pg_promote(true, 30)') === 't' ? 'PRIMARY' : 'LỖI'}`);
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
  const cut = () => Promise.all(RULES.flatMap(([cts, ports]) => cts.map((ct) =>
    // -C: luật đã có thì thôi -> chạy lại bao nhiêu lần cũng được (container vừa khởi động lại thì gắn lại ngay)
    exec(ct, ports.map((p) => { const rule = `OUTPUT -p tcp -d ${ip} --dport ${p} -j DROP`; return `(iptables -C ${rule} 2>/dev/null || iptables -A ${rule})`; }).join(' && ')))));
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
} else if (cmd === 'status' || cmd === 'doctor') {
  process.exit(ctl(cmd, ...args));
} else {
  console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).join('\n'));
}
