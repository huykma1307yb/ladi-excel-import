const $ = (id) => document.getElementById(id);
let rows = [];

const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/đ/g, 'd').replace(/Đ/g, 'd').toLowerCase().trim();

function detectColumn(h) {
  const n = norm(h);
  if (/(sdt|so dien thoai|dien thoai|phone|mobile|tel)/.test(n)) return 'phone';
  if (/(dia chi|address|addr)/.test(n)) return 'address';
  if (/(ten|name|khach)/.test(n)) return 'name';
  return null;
}

function fixPhone(p) {
  let s = String(p ?? '').replace(/[^\d+]/g, '');
  if (s.startsWith('+84')) s = '0' + s.slice(3);
  else if (s.startsWith('84') && s.length === 11) s = '0' + s.slice(2);
  else if (/^\d{9}$/.test(s)) s = '0' + s; // Excel bỏ mất số 0 đầu
  return s;
}

function parseSheet(aoa) {
  aoa = aoa.filter((r) => r.some((c) => String(c).trim() !== ''));
  if (!aoa.length) return [];
  const map = {};
  aoa[0].forEach((h, i) => { const k = detectColumn(h); if (k && map[k] === undefined) map[k] = i; });
  let body = aoa.slice(1);
  if (map.name === undefined && map.phone === undefined) {
    // Không có dòng tiêu đề: coi cột A, B, C là Tên, SĐT, Địa chỉ
    map.name = 0; map.phone = 1; map.address = 2; body = aoa;
  }
  return body.map((r) => ({
    name: String(r[map.name] ?? '').trim(),
    phone: fixPhone(r[map.phone]),
    address: map.address !== undefined ? String(r[map.address] ?? '').trim() : '',
  })).filter((r) => r.name || r.phone);
}

// Chạy trong trang: có ô nhập số điện thoại không?
const pageKey = (u) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/\/$/, ''); } catch { return u; } };

function hasPhoneForm() {
  return [...document.querySelectorAll('form input')].some((el) =>
    el.type === 'tel' || /phone|tel|sdt|dien_?thoai|mobile/i.test(el.name || '')
    || /điện thoại|sđt|sdt|phone/i.test(el.placeholder || ''));
}

function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function showPreview() {
  if (!rows.length) { $('preview').innerHTML = '<div class="err">Không đọc được dòng nào.</div>'; return; }
  const head = rows.slice(0, 5).map((r) => `<tr><td>${esc(r.name)}</td><td>${esc(r.phone)}</td><td>${esc(r.address)}</td></tr>`).join('');
  $('preview').innerHTML = `<table><tr><th>Tên</th><th>SĐT</th><th>Địa chỉ</th></tr>${head}</table>
    <div class="hint">Tổng ${rows.length} dòng${rows.length > 5 ? ' (hiện 5 dòng đầu)' : ''}.</div>`;
}

$('file').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const wb = XLSX.read(await f.arrayBuffer(), { type: 'array' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  rows = parseSheet(XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' }));
  await chrome.storage.local.set({ pendingRows: rows });
  showPreview();
  refreshButtons();
});

async function start(limit) {
  const url = $('url').value.trim();
  if (!/^https?:\/\//.test(url)) { alert('Nhập link landing page hợp lệ'); return; }
  const { thankKeys = [] } = await chrome.storage.local.get('thankKeys');
  if (thankKeys.includes(pageKey(url)) || /cam-?on|thank|thanh-?cong|success/i.test(new URL(url).pathname)) {
    alert('Link này là TRANG CẢM ƠN, không phải trang form:\n' + url + '\n\nMở trang LadiPage có form rồi bấm lại icon extension, hoặc dán đúng link trang form.');
    return;
  }
  const delay = Math.max(2, Number($('delay').value) || 5);
  let gapMin = Math.max(0, Number($('gapMin').value) || 0);
  let gapMax = Math.max(0, Number($('gapMax').value) || 0);
  if (gapMax < gapMin) [gapMin, gapMax] = [gapMax, gapMin];
  await chrome.storage.local.set({ delay, gapMin, gapMax });
  chrome.runtime.sendMessage({ type: 'start', url, delay, gapMin, gapMax, rows: limit ? rows.slice(0, limit) : rows });
}

$('test').onclick = () => start(1);
$('start').onclick = () => {
  if (confirm(`Gửi ${rows.length} dòng vào form tại:\n${$('url').value}\n\nTiếp tục?`)) start(0);
};
$('stop').onclick = () => chrome.runtime.sendMessage({ type: 'stop' });

$('download').onclick = async () => {
  const { job } = await chrome.storage.local.get('job');
  if (!job) return;
  const q = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const csv = '\ufeff' + ['Tên,SĐT,Địa chỉ,Kết quả,Ghi chú']
    .concat(job.results.map((r) => [r.name, r.phone, r.address, r.status, r.note].map(q).join(','))).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = 'ket-qua-nhap-ladi.csv';
  a.click();
};

let running = false;
function refreshButtons() {
  $('test').disabled = running || !rows.length;
  $('start').disabled = running || !rows.length;
  $('stop').disabled = !running;
}

function render(job) {
  if (!job) return;
  running = job.running;
  const ok = job.results.filter((r) => r.status === 'OK').length;
  const bad = job.results.length - ok;
  const wait = running && job.nextAt > Date.now() ? ` — chờ ${Math.ceil((job.nextAt - Date.now()) / 1000)}s tới dòng tiếp` : '';
  $('status').textContent = `${running ? 'Đang chạy' : 'Đã xong'}: ${job.results.length}/${job.total} — OK ${ok}, lỗi/không rõ ${bad}${wait}`;
  $('log').innerHTML = job.results.map((r, i) => {
    const cls = r.status === 'OK' ? 'ok' : r.status === 'LỖI' ? 'err' : 'warn';
    return `<div class="${cls}">${i + 1}. ${esc(r.name)} – ${esc(r.phone)}: ${r.status}${r.note ? ' (' + esc(r.note) + ')' : ''}</div>`;
  }).join('');
  $('log').scrollTop = 1e9;
  $('steps').textContent = (job.steps || []).join('\n');
  $('steps').scrollTop = 1e9;
  $('download').hidden = !job.results.length;
  refreshButtons();
}

let lastJob = null;
chrome.storage.onChanged.addListener((c) => { if (c.job) { lastJob = c.job.newValue; render(lastJob); } });
setInterval(() => { if (lastJob?.running && lastJob.nextAt) render(lastJob); }, 1000); // đếm ngược

(async () => {
  $('ver').textContent = 'v' + chrome.runtime.getManifest().version;
  chrome.storage.local.remove('lastUrl'); // link cũ có thể là trang cảm ơn → bỏ
  const s = await chrome.storage.local.get(['formUrl', 'delay', 'gapMin', 'gapMax', 'job', 'pendingRows']);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  // Tab đang mở có thể là trang cảm ơn → chỉ lấy link của nó nếu trang có form điền SĐT
  let tabHasForm = false;
  if (tab && /^https?:/.test(tab.url)) {
    try {
      const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: hasPhoneForm });
      tabHasForm = !!r?.result;
    } catch (e) { /* trang không cho chạy script */ }
  }
  if (tabHasForm) $('url').value = tab.url;
  else if (s.formUrl) {
    $('url').value = s.formUrl;
    $('urlHint').textContent = 'Tab đang mở không có form → dùng link form đã chạy được lần trước.';
  } else {
    $('urlHint').textContent = 'Tab đang mở không có form. Mở trang LadiPage có form rồi bấm lại icon, hoặc dán link form vào đây.';
  }
  if (s.delay) $('delay').value = s.delay;
  if (s.gapMin !== undefined) $('gapMin').value = s.gapMin;
  if (s.gapMax !== undefined) $('gapMax').value = s.gapMax;
  if (s.pendingRows?.length) { rows = s.pendingRows; showPreview(); }
  lastJob = s.job;
  render(s.job);
  refreshButtons();
})();
