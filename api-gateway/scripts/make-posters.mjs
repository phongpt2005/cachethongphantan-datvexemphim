// Sinh poster SVG (600×900) cho các phim hư cấu trong danh mục: tranh vẽ gốc của đồ án, không dùng ảnh có bản quyền.
// Chạy lại sau khi sửa: node api-gateway/scripts/make-posters.mjs  -> api-gateway/public/posters/<id>.svg
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'posters');
fs.mkdirSync(OUT, { recursive: true });

// Bộ sinh số giả ngẫu nhiên cố định theo hạt giống: chạy lại ra đúng tranh cũ
const rng = (seed) => () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

function frame({ id, title, tagline, credit, bg, accent, art }) {
  const words = title.toUpperCase().split(' ');
  // Tên phim 1–2 dòng, chữ đậm kiểu poster
  const lines = words.length > 2 ? [words.slice(0, Math.ceil(words.length / 2)).join(' '), words.slice(Math.ceil(words.length / 2)).join(' ')] : [words.join(' ')];
  const size = Math.min(80, Math.floor(820 / Math.max(...lines.map((l) => l.length)))); // chữ đậm in hoa rộng ~0,68 em
  const titleSvg = lines.map((l, i) => `<text x="300" y="${742 - (lines.length - 1 - i) * size * 0.98}" text-anchor="middle" font-family="'Segoe UI Black','Arial Black','Segoe UI',sans-serif" font-weight="900" font-size="${size}" letter-spacing="-1" fill="#fff">${esc(l)}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 900" width="600" height="900" role="img" aria-label="Poster phim ${esc(title)}">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${bg[0]}"/><stop offset="1" stop-color="${bg[1]}"/></linearGradient>
  <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1"><stop offset="0.45" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".88"/></linearGradient>
  <radialGradient id="glow" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="${accent}" stop-opacity=".9"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></radialGradient>
  <filter id="grain"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 .07 0"/></filter>
  <filter id="soft"><feGaussianBlur stdDeviation="6"/></filter>
</defs>
<rect width="600" height="900" fill="url(#bg)"/>
${art}
<rect width="600" height="900" fill="url(#fade)"/>
<rect width="600" height="900" filter="url(#grain)"/>
<text x="300" y="${742 - lines.length * size - 6}" text-anchor="middle" font-family="'Segoe UI',sans-serif" font-size="17" letter-spacing="5" fill="${accent}">${esc(tagline.toUpperCase())}</text>
${titleSvg}
<line x1="210" x2="390" y1="786" y2="786" stroke="${accent}" stroke-opacity=".6"/>
<text x="300" y="818" text-anchor="middle" font-family="'Segoe UI',sans-serif" font-size="15" fill="#fff" fill-opacity=".72">${esc(credit)}</text>
<text x="300" y="858" text-anchor="middle" font-family="'Segoe UI',sans-serif" font-size="13" letter-spacing="3" fill="#fff" fill-opacity=".45">PTIT CINEMA</text>
</svg>`;
}

const ARTS = {
  // Mắt bão: xoáy mây nhìn từ trên xuống, chớp, thành phố ven biển
  storm: (A) => {
    const r = rng(11);
    let arcs = '';
    for (let i = 0; i < 26; i++) {
      const rad = 30 + i * 13, a0 = r() * 360, len = 120 + r() * 150;
      const p = (a) => [300 + rad * Math.cos((a * Math.PI) / 180), 300 + rad * 0.82 * Math.sin((a * Math.PI) / 180)];
      const [x1, y1] = p(a0), [x2, y2] = p(a0 + len);
      arcs += `<path d="M${x1.toFixed(1)} ${y1.toFixed(1)} A${rad} ${(rad * 0.82).toFixed(1)} 0 ${len > 180 ? 1 : 0} 1 ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="#cfe8ff" stroke-opacity="${(0.12 + r() * 0.35).toFixed(2)}" stroke-width="${(3 + r() * 9).toFixed(1)}" stroke-linecap="round"/>`;
    }
    let city = '';
    for (let x = 0; x < 600; x += 22 + r() * 18) city += `<rect x="${x.toFixed(0)}" y="${(560 - r() * 120).toFixed(0)}" width="${(16 + r() * 20).toFixed(0)}" height="400" fill="#06101c"/>`;
    return `<circle cx="300" cy="300" r="220" fill="url(#glow)" opacity=".35"/>${arcs}<circle cx="300" cy="300" r="22" fill="#0b1b2d"/>
      <path d="M352 360 L322 450 L350 446 L316 540" fill="none" stroke="#e8f6ff" stroke-width="5" stroke-linejoin="round"/>${city}
      <rect y="600" width="600" height="300" fill="#06101c"/>`;
  },
  // Chuyến tàu cuối: đường ray hút về điểm tụ, dãy cửa sổ toa sáng, một ô tối
  train: (A) => {
    let rails = '';
    for (let i = 0; i < 16; i++) {
      const t = i / 15, y = 470 + t * t * 430, w = 20 + t * t * 520;
      rails += `<line x1="${300 - w / 2}" x2="${300 + w / 2}" y1="${y.toFixed(0)}" y2="${y.toFixed(0)}" stroke="#2a0c10" stroke-width="${(2 + t * 10).toFixed(1)}"/>`;
    }
    let windows = '';
    for (let i = 0; i < 7; i++) windows += `<rect x="${58 + i * 70}" y="250" width="48" height="64" rx="6" fill="${i === 6 ? '#0c0405' : '#ffd8a8'}" fill-opacity="${i === 6 ? 1 : 0.85}"/>`;
    return `<rect x="30" y="220" width="540" height="130" rx="18" fill="#1a0709"/>${windows}
      <text x="519" y="340" font-family="'Segoe UI',sans-serif" font-size="14" fill="#ff6b5e">7</text>
      <circle cx="300" cy="470" r="60" fill="url(#glow)"/>
      <path d="M290 470 L80 900 M310 470 L520 900" stroke="#ff6b5e" stroke-opacity=".75" stroke-width="5"/>${rails}`;
  },
  // Thành phố không ngủ: phố đêm, cửa sổ sáng lốm đốm, trăng khuyết, hai bóng người
  city: (A) => {
    const r = rng(7);
    let city = '';
    for (let x = -10; x < 610; ) {
      const w = 40 + r() * 60, h = 180 + r() * 300;
      city += `<rect x="${x.toFixed(0)}" y="${(640 - h).toFixed(0)}" width="${w.toFixed(0)}" height="${h.toFixed(0)}" fill="#160a22"/>`;
      for (let wy = 640 - h + 14; wy < 620; wy += 22) for (let wx = x + 8; wx < x + w - 10; wx += 14) if (r() > 0.62) city += `<rect x="${wx.toFixed(0)}" y="${wy.toFixed(0)}" width="6" height="9" fill="#ffd9f5" fill-opacity="${(0.4 + r() * 0.6).toFixed(2)}"/>`;
      x += w + 4;
    }
    return `<circle cx="440" cy="150" r="58" fill="#f6e6ff"/><circle cx="462" cy="136" r="56" fill="#3d1f52"/>${city}
      <rect y="640" width="600" height="260" fill="#0e0617"/><line x1="0" x2="600" y1="642" y2="642" stroke="#f0a6ff" stroke-width="3"/>
      <g fill="#05020a"><circle cx="280" cy="596" r="9"/><rect x="273" y="606" width="14" height="36" rx="5"/><circle cx="312" cy="598" r="8"/><rect x="306" y="607" width="13" height="35" rx="5"/></g>`;
  },
  // Mùa hè ở Hội An: chuỗi đèn lồng, mái ngói, sông phản chiếu
  lantern: (A) => {
    const r = rng(3), cols = ['#ffc46b', '#ff7a4d', '#ffe08a', '#ff5d6c', '#ffb35c'];
    let lan = '';
    for (let row = 0; row < 3; row++) {
      const y0 = 120 + row * 120;
      lan += `<path d="M-10 ${y0} Q300 ${y0 + 60} 610 ${y0}" fill="none" stroke="#2a1405" stroke-width="2"/>`;
      for (let i = 0; i < 6; i++) {
        const x = 40 + i * 104 + row * 20, t = (x + 10) / 620, y = y0 + 4 * 60 * t * (1 - t) + 34, c = cols[Math.floor(r() * cols.length)];
        lan += `<line x1="${x}" x2="${x}" y1="${(y - 34).toFixed(0)}" y2="${(y - 18).toFixed(0)}" stroke="#2a1405"/><ellipse cx="${x}" cy="${y.toFixed(0)}" rx="26" ry="32" fill="${c}"/><rect x="${x - 10}" y="${(y - 36).toFixed(0)}" width="20" height="6" fill="#3a1d07"/><rect x="${x - 10}" y="${(y + 28).toFixed(0)}" width="20" height="6" fill="#3a1d07"/><circle cx="${x}" cy="${y.toFixed(0)}" r="44" fill="${c}" opacity=".16" filter="url(#soft)"/>`;
      }
    }
    return `${lan}<path d="M0 560 L110 520 L220 560 L330 515 L440 560 L600 520 L600 620 L0 620 Z" fill="#2a1405"/>
      <rect y="620" width="600" height="280" fill="#3a2008"/>
      <g opacity=".35">${[0, 1, 2, 3, 4].map((i) => `<rect x="${70 + i * 110}" y="${650 + (i % 2) * 30}" width="34" height="80" rx="16" fill="${cols[i]}"/>`).join('')}</g>`;
  },
  // Người gác hải đăng: tháp đèn, chùm sáng quét, sóng
  lighthouse: (A) => {
    let waves = '';
    for (let i = 0; i < 9; i++) waves += `<path d="M0 ${600 + i * 34} Q75 ${585 + i * 34} 150 ${600 + i * 34} T300 ${600 + i * 34} T450 ${600 + i * 34} T600 ${600 + i * 34}" fill="none" stroke="#7fe0c8" stroke-opacity="${(0.12 + i * 0.05).toFixed(2)}" stroke-width="3"/>`;
    return `<path d="M330 250 L600 120 L600 330 Z" fill="#7fe0c8" opacity=".22"/><path d="M330 250 L0 160 L0 300 Z" fill="#7fe0c8" opacity=".12"/>
      <circle cx="330" cy="250" r="70" fill="url(#glow)"/>
      <path d="M300 600 L312 270 L348 270 L360 600 Z" fill="#e9f5f1"/><path d="M304 480 L356 480 L358 520 L302 520 Z M308 360 L352 360 L353 395 L307 395 Z" fill="#c9443c"/>
      <rect x="306" y="226" width="48" height="44" rx="4" fill="#fff7cf"/><path d="M298 226 L330 196 L362 226 Z" fill="#0f3b3a"/>
      <path d="M200 610 Q330 560 460 610 Z" fill="#0a2626"/><rect y="605" width="600" height="300" fill="#082222"/>${waves}`;
  },
  // Đội bay đêm: tre, đường bay đom đóm, ông sao
  fireflies: (A) => {
    const r = rng(5);
    let flies = '';
    for (let i = 0; i < 40; i++) {
      const t = i / 39, x = 80 + t * 440 + Math.sin(t * 9) * 40, y = 620 - t * 420 + Math.cos(t * 7) * 50;
      flies += `<circle cx="${x.toFixed(0)}" cy="${y.toFixed(0)}" r="${(2 + r() * 4).toFixed(1)}" fill="#ffe27a"/><circle cx="${x.toFixed(0)}" cy="${y.toFixed(0)}" r="14" fill="#ffe27a" opacity=".18"/>`;
    }
    let bamboo = '';
    for (const x of [30, 70, 520, 560]) bamboo += `<rect x="${x}" y="0" width="16" height="900" fill="#0c1230"/>${[120, 300, 480, 660].map((y) => `<rect x="${x - 2}" y="${y}" width="20" height="5" fill="#070b1f"/>`).join('')}`;
    const star = Array.from({ length: 10 }, (_, i) => { const a = (i * Math.PI) / 5 - Math.PI / 2, rr = i % 2 ? 26 : 62; return `${(470 + rr * Math.cos(a)).toFixed(0)},${(170 + rr * Math.sin(a)).toFixed(0)}`; }).join(' ');
    return `${bamboo}<polygon points="${star}" fill="#ff5d6c"/><circle cx="470" cy="170" r="90" fill="#ff5d6c" opacity=".18" filter="url(#soft)"/>
      <path d="M80 620 C160 540 200 470 260 420 S420 300 520 200" fill="none" stroke="#ffe27a" stroke-opacity=".25" stroke-dasharray="4 10" stroke-width="3"/>${flies}`;
  },
  // Mã nguồn đỏ: cột mã chảy, lưới bản đồ, nút nguồn đỏ
  code: (A) => {
    const r = rng(13);
    let code = '';
    for (let c = 0; c < 22; c++) {
      const x = 14 + c * 27;
      for (let k = 0; k < 18; k++) if (r() > 0.35) code += `<text x="${x}" y="${(40 + k * 32 + r() * 6).toFixed(0)}" font-family="Consolas,monospace" font-size="18" fill="#ff4d5e" fill-opacity="${(0.08 + r() * 0.4).toFixed(2)}">${r() > 0.5 ? 1 : 0}</text>`;
    }
    let grid = '';
    for (let i = 0; i <= 12; i++) grid += `<line x1="${i * 50}" x2="${300 + (i * 50 - 300) * 2.2}" y1="480" y2="900" stroke="#ff4d5e" stroke-opacity=".2"/>`;
    for (let j = 0; j < 8; j++) { const y = 480 + j * j * 7; grid += `<line x1="0" x2="600" y1="${y}" y2="${y}" stroke="#ff4d5e" stroke-opacity=".18"/>`; }
    return `${code}${grid}<circle cx="300" cy="300" r="110" fill="url(#glow)" opacity=".6"/>
      <circle cx="300" cy="300" r="74" fill="none" stroke="#ff4d5e" stroke-width="14" stroke-dasharray="380 85" transform="rotate(-62 300 300)"/>
      <line x1="300" x2="300" y1="210" y2="300" stroke="#ff4d5e" stroke-width="14" stroke-linecap="round"/>`;
  },
  // Tết ở làng gốm: bình gốm có vết nứt, cành mai
  pottery: (A) => {
    const r = rng(17);
    let blossoms = '';
    for (let i = 0; i < 26; i++) {
      const x = 330 + r() * 260, y = 40 + r() * 300;
      blossoms += `<g transform="translate(${x.toFixed(0)} ${y.toFixed(0)})">${[0, 72, 144, 216, 288].map((a) => `<ellipse rx="7" ry="11" cy="-9" fill="#ffd36b" transform="rotate(${a})"/>`).join('')}<circle r="4" fill="#c2410c"/></g>`;
    }
    return `<path d="M600 60 C520 120 480 200 420 260 M520 140 C470 150 430 120 390 90 M470 220 C500 260 530 300 590 320" stroke="#2a1206" stroke-width="7" fill="none" stroke-linecap="round"/>${blossoms}
      <ellipse cx="260" cy="640" rx="170" ry="26" fill="#1c0c04"/>
      <path d="M200 300 C200 340 230 350 230 380 C150 420 110 500 120 560 C135 630 200 650 260 650 C320 650 385 630 400 560 C410 500 370 420 290 380 C290 350 320 340 320 300 Z" fill="#c96a32"/>
      <path d="M150 470 C200 455 320 455 370 470" stroke="#7a3412" stroke-width="10" fill="none"/>
      <path d="M262 300 L250 360 L272 420 L246 500 L266 560 L250 648" stroke="#1c0c04" stroke-width="5" fill="none" stroke-linejoin="round"/>`;
  },
};

// Hoạ tiết chung cho các phim còn lại (A = màu nhấn, seed cố định theo id phim)
Object.assign(ARTS, {
  sun: (A, r) => `<circle cx="300" cy="330" r="150" fill="${A}" opacity=".9"/><circle cx="300" cy="330" r="260" fill="url(#glow)" opacity=".5"/>
    ${Array.from({ length: 7 }, (_, i) => `<rect x="0" y="${380 + i * 22}" width="600" height="${6 + i * 2}" fill="#000" opacity="${(0.25 + i * 0.08).toFixed(2)}"/>`).join('')}
    <path d="M0 620 Q150 560 300 600 T600 580 L600 900 L0 900Z" fill="#000" opacity=".55"/>`,
  mountain: (A, r) => [0, 1, 2, 3].map((k) => { let d = `M0 ${700 - k * 20}`; for (let x = 0; x <= 600; x += 60) d += ` L${x} ${(520 - k * 70 + r() * 120 - (x % 120 ? 60 : 0)).toFixed(0)}`; return `<path d="${d} L600 900 L0 900Z" fill="${k === 3 ? A : '#000'}" opacity="${[0.75, 0.55, 0.35, 0.25][k]}"/>`; }).reverse().join('') + `<circle cx="430" cy="190" r="46" fill="${A}" opacity=".85"/>`,
  wave: (A, r) => Array.from({ length: 14 }, (_, i) => `<path d="M0 ${330 + i * 34} Q75 ${300 + i * 34 + r() * 30} 150 ${330 + i * 34} T300 ${330 + i * 34} T450 ${330 + i * 34} T600 ${330 + i * 34}" fill="none" stroke="${A}" stroke-opacity="${(0.08 + i * 0.05).toFixed(2)}" stroke-width="${(2 + i * 0.6).toFixed(1)}"/>`).join('') + `<circle cx="300" cy="230" r="70" fill="url(#glow)"/>`,
  moon: (A, r) => `<circle cx="300" cy="300" r="120" fill="${A}" opacity=".85"/><circle cx="340" cy="270" r="112" fill="#000" opacity=".55"/>
    ${Array.from({ length: 60 }, () => `<circle cx="${(r() * 600).toFixed(0)}" cy="${(r() * 520).toFixed(0)}" r="${(r() * 1.8 + .3).toFixed(1)}" fill="#fff" opacity="${(r() * .7).toFixed(2)}"/>`).join('')}
    <path d="M140 900 L140 560 L300 440 L460 560 L460 900Z" fill="#000" opacity=".8"/><rect x="270" y="640" width="60" height="90" fill="${A}" opacity=".7"/>`,
  grid: (A, r) => { let g = ''; for (let y = 0; y < 9; y++) for (let x = 0; x < 6; x++) if (r() > 0.45) g += `<rect x="${x * 100 + 10}" y="${y * 70 + 40}" width="80" height="50" rx="6" fill="${r() > 0.8 ? A : '#fff'}" opacity="${(r() * 0.22 + (r() > 0.8 ? .4 : .04)).toFixed(2)}"/>`; return g + `<path d="M300 140 L360 260 L300 380 L240 260Z" fill="${A}"/>`; },
  rings: (A, r) => Array.from({ length: 9 }, (_, i) => `<circle cx="300" cy="320" r="${30 + i * 32}" fill="none" stroke="${A}" stroke-width="${(1 + r() * 5).toFixed(1)}" stroke-opacity="${(0.9 - i * 0.09).toFixed(2)}" stroke-dasharray="${(10 + r() * 120).toFixed(0)} ${(6 + r() * 40).toFixed(0)}"/>`).join('') + `<circle cx="300" cy="320" r="16" fill="${A}"/>`,
  stripes: (A, r) => Array.from({ length: 12 }, (_, i) => `<rect x="${i * 50}" y="0" width="${(10 + r() * 30).toFixed(0)}" height="900" fill="${i % 3 ? '#000' : A}" opacity="${(i % 3 ? 0.35 : 0.22).toFixed(2)}"/>`).join('') + `<ellipse cx="300" cy="330" rx="90" ry="120" fill="#000" opacity=".8"/><ellipse cx="300" cy="300" rx="40" ry="16" fill="${A}"/>`,
  forest: (A, r) => [0, 1, 2].map((k) => Array.from({ length: 9 }, (_, i) => { const x = i * 75 + r() * 40 - 20, h = 260 + r() * 200 + k * 60, y = 760 - h + k * 40; return `<path d="M${x.toFixed(0)} ${y.toFixed(0)} L${(x + 50).toFixed(0)} ${(y + h).toFixed(0)} L${(x - 50).toFixed(0)} ${(y + h).toFixed(0)}Z" fill="${k === 0 ? A : '#000'}" opacity="${[0.3, 0.55, 0.8][k]}"/>`; }).join('')).join('') + `<circle cx="300" cy="200" r="90" fill="url(#glow)"/>`,
  rain: (A, r) => Array.from({ length: 120 }, () => { const x = r() * 640, y = r() * 900; return `<line x1="${x.toFixed(0)}" y1="${y.toFixed(0)}" x2="${(x - 14).toFixed(0)}" y2="${(y + 40).toFixed(0)}" stroke="#cfe2ff" stroke-opacity="${(r() * .35).toFixed(2)}" stroke-width="1.5"/>`; }).join('') + `<path d="M150 360 Q300 200 450 360Z" fill="${A}"/><line x1="300" y1="300" x2="300" y2="560" stroke="${A}" stroke-width="6"/><path d="M300 560 q0 30 -26 30" fill="none" stroke="${A}" stroke-width="6"/>`,
  stars: (A, r) => Array.from({ length: 140 }, () => `<circle cx="${(r() * 600).toFixed(0)}" cy="${(r() * 700).toFixed(0)}" r="${(r() * 2 + .3).toFixed(1)}" fill="#fff" opacity="${(r() * .9).toFixed(2)}"/>`).join('') + `<circle cx="300" cy="320" r="110" fill="${A}" opacity=".85"/><ellipse cx="300" cy="320" rx="200" ry="34" fill="none" stroke="#fff" stroke-opacity=".6" stroke-width="4" transform="rotate(-18 300 320)"/>`,
  road: (A, r) => `<path d="M270 470 L330 470 L560 900 L40 900Z" fill="#000" opacity=".7"/>${Array.from({ length: 8 }, (_, i) => { const t = i / 8, y = 480 + t * t * 420, w = 3 + t * 14; return `<rect x="${(300 - w / 2).toFixed(0)}" y="${y.toFixed(0)}" width="${w.toFixed(0)}" height="${(8 + t * 40).toFixed(0)}" fill="${A}"/>`; }).join('')}<circle cx="300" cy="420" r="80" fill="url(#glow)"/><rect y="0" width="600" height="470" fill="${A}" opacity=".08"/>`,
  bloom: (A, r) => Array.from({ length: 18 }, () => { const x = r() * 600, y = r() * 600, s = 20 + r() * 50; return `<g transform="translate(${x.toFixed(0)} ${y.toFixed(0)})" opacity="${(0.4 + r() * 0.6).toFixed(2)}">${[0, 60, 120, 180, 240, 300].map((a) => `<ellipse rx="${(s * .32).toFixed(0)}" ry="${(s * .6).toFixed(0)}" cy="${(-s * .5).toFixed(0)}" fill="${A}" transform="rotate(${a})"/>`).join('')}<circle r="${(s * .2).toFixed(0)}" fill="#fff"/></g>`; }).join(''),
});

// Danh mục đọc thẳng từ inventory-service (một nguồn dữ liệu cho cả CSDL lẫn poster)
const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'inventory-service', 'src', 'catalog', 'films.data.ts'), 'utf8');
const FILMS = JSON.parse(src.slice(src.indexOf('= [') + 2, src.lastIndexOf(']') + 1));
const BACK = path.join(OUT, '..', 'backdrops');
fs.mkdirSync(BACK, { recursive: true });
const darker = (hex, k) => '#' + hex.slice(1).match(/../g).map((h) => Math.round(parseInt(h, 16) * k).toString(16).padStart(2, '0')).join('');

for (const f of FILMS) {
  const [base, accent] = f.palette.split(',');
  const seed = [...f.id].reduce((h, c) => (h * 33 + c.charCodeAt(0)) % 100000, 5);
  const art = ARTS[f.motif](accent, rng(seed));
  fs.writeFileSync(path.join(OUT, `${f.id}.svg`), frame({ id: f.id, title: f.title, tagline: f.tagline, credit: `Đạo diễn ${f.director}`, bg: [base, darker(base, 0.35)], accent, art }));
  // Ảnh nền ngang 16:9 cho banner / băng chuyền: hoạ tiết đặt bên phải, bên trái tối dần để đặt chữ
  const art2 = ARTS[f.motif](accent, rng(seed));
  fs.writeFileSync(path.join(BACK, `${f.id}.svg`), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice">
<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${darker(base, 0.5)}"/><stop offset="1" stop-color="${base}"/></linearGradient>
<radialGradient id="glow" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="${accent}" stop-opacity=".9"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></radialGradient>
<filter id="soft"><feGaussianBlur stdDeviation="6"/></filter><filter id="blur"><feGaussianBlur stdDeviation="22"/></filter></defs>
<rect width="1600" height="900" fill="url(#bg)"/>
<g transform="translate(40 0) scale(1)" opacity=".35" filter="url(#blur)">${art2}</g>
<g transform="translate(900 0)">${art2}</g>
<circle cx="1200" cy="380" r="520" fill="url(#glow)" opacity=".18"/>
</svg>`);
}
console.log(`Đã sinh ${FILMS.length} poster + ${FILMS.length} ảnh nền vào ${OUT} và ${BACK}`);
