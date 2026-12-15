// Kiểm tra đổi proto có phá tương thích với bản đang chạy không (buf breaking, chạy trong Docker, không cần cài buf).
//
//   node deploy/test/proto-check.mjs            so shared/protos hiện tại với commit HEAD
//   node deploy/test/proto-check.mjs main       so với nhánh / commit khác
//   node deploy/test/proto-check.mjs --demo     tự thử: đổi số thứ tự một trường rồi cho buf bắt lỗi
//
// Vì sao cần: lúc nâng cấp từng máy, gateway bản MỚI gọi booking-service bản CŨ (và ngược lại) trong vài phút.
// Thêm trường mới = an toàn (bản cũ bỏ qua trường lạ). Đổi số thứ tự, kiểu, tên trường hay xoá trường = bản cũ
// đọc sai dữ liệu mà không báo lỗi. Mã thoát 0 = tương thích, 1 = phá tương thích.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROTOS = path.join(ROOT, 'shared', 'protos');
const IMAGE = 'bufbuild/buf:1.47.2';
const args = process.argv.slice(2);
const demo = args.includes('--demo');
const ref = args.find((a) => !a.startsWith('--')) || 'HEAD';
const files = fs.readdirSync(PROTOS).filter((f) => f.endsWith('.proto') || f === 'buf.yaml');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'proto-check-'));
const oldDir = path.join(tmp, 'old');
const newDir = path.join(tmp, 'new');
fs.mkdirSync(oldDir); fs.mkdirSync(newDir);
for (const f of files) fs.copyFileSync(path.join(PROTOS, f), path.join(newDir, f));
fs.copyFileSync(path.join(PROTOS, 'buf.yaml'), path.join(oldDir, 'buf.yaml'));

if (demo) {
  // Bản "cũ" = hiện tại; bản "mới" = đổi số thứ tự trường seq của QueueState (4 -> 9): lỗi kinh điển khi sửa tay
  for (const f of files) fs.copyFileSync(path.join(PROTOS, f), path.join(oldDir, f));
  const p = path.join(newDir, 'booking.proto');
  const src = fs.readFileSync(p, 'utf8');
  const broken = src.replace(/int32 seq = 4;/, 'int32 seq = 9;').replace(/int32 admittedUpto = 6;/, 'int64 admittedUpto = 6;');
  if (broken === src) { console.error('Không tìm thấy trường mẫu để sửa trong booking.proto'); process.exit(2); }
  fs.writeFileSync(p, broken);
  console.log('Thử nghiệm: đổi "int32 seq = 4" -> "= 9" và "int32 admittedUpto" -> "int64" trong booking.proto\n');
} else {
  for (const f of files.filter((x) => x.endsWith('.proto'))) {
    try {
      fs.writeFileSync(path.join(oldDir, f), execFileSync('git', ['show', `${ref}:shared/protos/${f}`], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    } catch { console.log(`· ${f}: chưa có ở ${ref} (file mới) — bỏ qua`); }
  }
}

const r = spawnSync('docker', ['run', '--rm', '-v', `${newDir}:/new:ro`, '-v', `${oldDir}:/old:ro`, IMAGE, 'breaking', '/new', '--against', '/old'], { encoding: 'utf8' });
fs.rmSync(tmp, { recursive: true, force: true });
if (r.error || (r.status !== 0 && r.status !== 100)) {
  console.error(`Không chạy được buf (${r.error?.message || r.stderr.trim()}). Docker Desktop đã chạy chưa?`);
  process.exit(2);
}
const out = (r.stdout + r.stderr).trim().split(/\r?\n/).filter(Boolean).map((l) => l.replace(/^\/new\//, 'shared/protos/'));
if (!out.length) {
  console.log(`✔ shared/protos tương thích với ${demo ? 'bản gốc' : ref}: bản dịch vụ cũ và mới chạy song song được.`);
  process.exit(0);
}
console.log(`✘ ${out.length} thay đổi PHÁ TƯƠNG THÍCH so với ${demo ? 'bản gốc' : ref}:`);
for (const l of out) console.log('  ' + l);
console.log('\nCách sửa: giữ số thứ tự / kiểu / tên trường cũ; cần đổi thì thêm trường MỚI, chuyển dần, rồi mới bỏ trường cũ (đánh dấu reserved).');
process.exit(1);
