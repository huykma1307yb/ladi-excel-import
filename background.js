// Điều khiển: mở landing page, điền từng dòng vào form, bấm gửi, ghi kết quả.
// Tiến độ được lưu trong storage → nếu Chrome tắt ngầm service worker (hay xảy ra khi
// trang chuyển sang trang cảm ơn), lần thức dậy sau sẽ tự chạy tiếp từ dòng chưa gửi.
let stopFlag = false;
let running = false;
let jobTabId = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const save = (job) => chrome.storage.local.set({ job });
const badge = (text, color = '#1a73e8') => {
  chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
  chrome.action.setBadgeText({ text: String(text) }).catch(() => {});
};
// Nhật ký từng bước (hiện trong popup) để biết đang làm gì / kẹt ở đâu
let curJob = null;
function step(msg) {
  if (!curJob) return;
  const t = new Date().toTimeString().slice(0, 8);
  curJob.steps = [...(curJob.steps || []), `${t} ${msg}`].slice(-40);
  save(curJob);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'start' && !running) startJob(msg);
  if (msg.type === 'stop') stopJob();
});

// Đồng hồ báo thức: đánh thức service worker mỗi 30s, nếu job còn dở thì chạy tiếp
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'keepalive') resumeIfNeeded(); });
chrome.runtime.onStartup.addListener(resumeIfNeeded);
resumeIfNeeded();

async function resumeIfNeeded() {
  if (running) return;
  const { job } = await chrome.storage.local.get('job');
  if (!job?.running) { chrome.alarms.clear('keepalive'); return; }
  if (job.stopRequested || !job.rows) { job.running = false; await save(job); return; }
  runJob(job);
}

async function startJob(msg) {
  const job = {
    running: true, total: msg.rows.length, results: [], url: msg.url, rows: msg.rows,
    delay: msg.delay, gapMin: msg.gapMin ?? 0, gapMax: msg.gapMax ?? 0,
    tabId: null, inProgress: null, stopRequested: false,
  };
  await save(job);
  runJob(job);
}

// Dừng ngay: đóng tab đang chạy để cắt dòng đang gửi dở
async function stopJob() {
  stopFlag = true;
  const { job } = await chrome.storage.local.get('job');
  const tabId = jobTabId ?? job?.tabId;
  if (tabId != null) chrome.tabs.remove(tabId).catch(() => {});
  if (job) {
    job.stopRequested = true;
    if (!running) job.running = false;
    await save(job);
  }
}

// Người dùng tự đóng tab đang chạy cũng coi như bấm Dừng
chrome.tabs.onRemoved.addListener((id) => { if (id === jobTabId) stopFlag = true; });

// Trang cảm ơn mở ở tab mới → đóng luôn, tab chính vẫn quay lại form
chrome.tabs.onCreated.addListener((t) => {
  if (jobTabId !== null && t.openerTabId === jobTabId) chrome.tabs.remove(t.id).catch(() => {});
});

// So trang theo tên miền + đường dẫn (bỏ ?query, #hash) để biết đang ở form hay trang khác
const pageKey = (u) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/\/$/, ''); } catch { return u; } };

// Mở lại landing page và chờ chính trang đó tải xong (không nhầm với trang cảm ơn cũ)
async function openForm(tabId, url) {
  const prev = pageKey((await chrome.tabs.get(tabId)).url || '');
  await chrome.tabs.update(tabId, { url, active: true });
  const deadline = Date.now() + 30000;
  await sleep(500);
  while (Date.now() < deadline && !stopFlag) {
    const t = await chrome.tabs.get(tabId);
    const key = pageKey(t.url || '');
    // Đúng trang form, hoặc đã rời trang cũ (trường hợp link form tự chuyển sang đường dẫn khác)
    if (t.status === 'complete' && (key === pageKey(url) || (key !== prev && prev !== pageKey(url)))) return true;
    await sleep(300);
  }
  return false;
}

// Chờ trang hiện form có ô SĐT (trang cảm ơn sẽ không có)
async function waitForForm(tabId, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end && !stopFlag) {
    try {
      const r = await withTimeout(chrome.scripting.executeScript({
        target: { tabId },
        func: () => [...document.querySelectorAll('form input')].some((el) =>
          el.type === 'tel' || /phone|tel|sdt|dien_?thoai|mobile/i.test(el.name || '')
          || /điện thoại|sđt|sdt|phone/i.test(el.placeholder || '')),
      }), 3000);
      if (r?.[0]?.result) return true;
    } catch (e) { /* trang đang tải */ }
    await sleep(500);
  }
  return false;
}

// executeScript có thể treo mãi nếu trang chuyển đi giữa chừng → đặt giới hạn thời gian
const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);

async function runJob(job) {
  if (running) return;
  running = true;
  stopFlag = false;
  curJob = job;
  chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);

  try {
    // Dùng lại tab cũ nếu còn (trường hợp chạy tiếp), không thì mở tab mới
    let tab = job.tabId != null ? await chrome.tabs.get(job.tabId).catch(() => null) : null;
    if (!tab) tab = await chrome.tabs.create({ url: 'about:blank', active: true });
    jobTabId = job.tabId = tab.id;
    await save(job);

    while (job.results.length < job.rows.length) {
      if (stopFlag) break;
      const i = job.results.length;
      const row = job.rows[i];

      // Bị tắt ngang lúc đang gửi dòng này → có thể đã gửi rồi, không gửi lại để tránh trùng đơn
      if (job.inProgress === i) {
        job.results.push({ ...row, status: 'KHÔNG RÕ', note: 'bị gián đoạn khi đang gửi – kiểm tra trong LadiPage xem đã có chưa' });
        job.inProgress = null;
        await save(job);
        continue;
      }

      let fresh = false;
      if (i > 0) {
        // Quay về trang form NGAY (không đứng ở trang cảm ơn), rồi mới chờ giãn cách
        step(`Dòng ${i + 1}: quay về trang form`);
        await openForm(tab.id, job.url);
        fresh = true;
        if (!job.nextAt) job.nextAt = Date.now() + (job.gapMin + Math.random() * (job.gapMax - job.gapMin)) * 1000;
        step(`Dòng ${i + 1}: chờ giãn cách ${Math.max(0, Math.round((job.nextAt - Date.now()) / 1000))}s`);
        while (!stopFlag && Date.now() < job.nextAt) {
          badge(Math.ceil((job.nextAt - Date.now()) / 1000) + 's', '#888');
          await sleep(250);
        }
        if (stopFlag) break;
      }
      job.nextAt = null;
      job.inProgress = i;
      await save(job);
      badge(`${i + 1}/${job.rows.length}`);

      const res = await submitOne(tab.id, job.url, row, job.delay * 1000, fresh);
      step(`Dòng ${i + 1}: ${res.status}${res.note ? ' – ' + res.note : ''}`);
      if (stopFlag) break; // dòng đang dở bị cắt ngang → không ghi kết quả
      const noForm = res.noForm; delete res.noForm;
      job.results.push({ ...row, ...res });
      // Ngay dòng đầu đã không thấy form → link sai (vd. link trang cảm ơn), dừng luôn
      if (noForm && job.results.every((r) => r.status === 'LỖI')) {
        job.results.push({ name: '', phone: '', address: '', status: 'LỖI',
          note: 'ĐÃ DỪNG: link không phải trang form – mở trang LadiPage có form rồi chạy lại' });
        job.inProgress = null;
        break;
      }
      job.inProgress = null;
      await save(job);
    }

    // Xong (kể cả Thử 1 dòng): đưa tab về lại trang form
    if (!stopFlag) { step('Xong – quay về trang form'); await chrome.tabs.update(tab.id, { url: job.url }).catch(() => {}); }
  } catch (e) {
    if (!stopFlag) job.results.push({ name: '', phone: '', address: '', status: 'LỖI', note: 'Dừng: ' + e.message });
    step('Lỗi: ' + e.message);
  } finally {
    badge('');
    curJob = null;
    clearInterval(keepAlive);
    chrome.alarms.clear('keepalive');
    jobTabId = null;
    job.running = false;
    job.nextAt = null;
    running = false;
    await save(job);
  }
}

async function submitOne(tabId, url, row, waitMs, fresh) {
  // Dù đang ở trang cảm ơn hay trang nào khác: mở lại trang form gốc, thấy form rồi mới điền
  let ready = false;
  if (fresh) {
    // Vừa mở lại form trong lúc giãn cách → nếu tab vẫn ở form thì dùng luôn
    const t = await chrome.tabs.get(tabId);
    if (pageKey(t.url || '') === pageKey(url)) ready = await waitForForm(tabId, 3000);
  }
  for (let attempt = 0; attempt < 3 && !ready && !stopFlag; attempt++) {
    step(attempt ? `mở lại trang form (lần ${attempt + 1})` : 'mở trang form');
    await openForm(tabId, url);
    ready = await waitForForm(tabId, 8000);
  }
  if (stopFlag) return { status: 'LỖI', note: 'đã dừng' };
  if (!ready) {
    const t = await chrome.tabs.get(tabId);
    return { status: 'LỖI', note: 'mở lại 3 lần vẫn không thấy form (đang ở ' + t.url + ')', noForm: true };
  }
  chrome.storage.local.set({ formUrl: url }); // link này chắc chắn là trang form
  await sleep(800); // chờ script LadiPage khởi tạo xong
  step('thấy form – điền và bấm gửi');

  // Chạy song song: điền + gửi trong trang, và canh tab rời trang form (sang trang cảm ơn)
  let leftForm = false;
  const watcher = (async () => {
    const end = Date.now() + waitMs + 15000;
    while (Date.now() < end && !stopFlag && !leftForm) {
      await sleep(300);
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t) return 'gone';
      if (t.url && !t.url.startsWith('about:') && pageKey(t.url) !== pageKey(url)) { leftForm = true; return 'left'; }
    }
    return null;
  })();
  let result = null;
  try {
    const out = await Promise.race([
      chrome.scripting.executeScript({ target: { tabId }, func: fillAndSubmit, args: [row, waitMs] })
        .then((res) => ({ res })).catch(() => ({ res: null })),
      watcher.then((w) => ({ w })),
    ]);
    result = out.res?.[0]?.result || null;
  } finally {
    leftForm = true; // dừng watcher
  }

  if (!result || result.status === 'NAVIGATED') {
    await sleep(500);
    const t = await chrome.tabs.get(tabId);
    const moved = t.url && pageKey(t.url) !== pageKey(url);
    if (moved) {
      // Ghi nhớ trang cảm ơn để popup không bao giờ lấy nhầm nó làm link form
      const { thankKeys = [] } = await chrome.storage.local.get('thankKeys');
      if (!thankKeys.includes(pageKey(t.url))) chrome.storage.local.set({ thankKeys: [...thankKeys, pageKey(t.url)].slice(-50) });
    }
    return moved
      ? { status: 'OK', note: 'chuyển tới ' + t.url }
      : { status: 'KHÔNG RÕ', note: 'không xác nhận được kết quả' };
  }
  return result;
}


// ===== Chạy bên trong trang =====
async function fillAndSubmit(row, waitMs) {
  const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd').replace(/Đ/g, 'd').toLowerCase();
  const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)
    && getComputedStyle(el).visibility !== 'hidden';

  const kindOf = (el) => {
    const n = norm(el.name), p = norm(el.placeholder), t = (el.type || '').toLowerCase();
    if (t === 'tel' || /phone|tel|sdt|dien_?thoai|mobile/.test(n) || /dien thoai|sdt|so dt|phone/.test(p)) return 'phone';
    if (/address|dia_?chi/.test(n) || /dia chi|address/.test(p)) return 'address';
    if (t === 'email' || /email/.test(n)) return 'email';
    if (/^(name|full_?name|ho_?ten|ten|ho_va_ten)$/.test(n) || /ho (va )?ten|ten|name/.test(p)) return 'name';
    return null;
  };

  const fieldsOf = (form) => {
    const f = {};
    form.querySelectorAll('input, textarea').forEach((el) => {
      if (['hidden', 'submit', 'button', 'checkbox', 'radio'].includes(el.type)) return;
      const k = kindOf(el);
      if (k && !f[k]) f[k] = el;
    });
    return f;
  };

  // Chọn form: ưu tiên form đang hiển thị và có ô SĐT
  const forms = [...document.querySelectorAll('form')].map((form) => ({ form, f: fieldsOf(form) }))
    .filter((x) => x.f.phone || x.f.name);
  const pick = forms.find((x) => visible(x.form) && x.f.phone) || forms.find((x) => x.f.phone) || forms[0];
  if (!pick) return { status: 'LỖI', note: 'không tìm thấy form trên trang' };
  const { form, f } = pick;

  const setVal = (el, v) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    el.focus();
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  };

  // ===== Lựa chọn (radio / checkbox / select): chưa chọn → chọn mục đầu tiên =====
  const inForm = (el) => el.form === form || form.contains(el);
  const choiceInputs = () => [...document.querySelectorAll('input[type=radio], input[type=checkbox]')].filter(inForm);
  const groupsOf = () => {
    const g = {};
    choiceInputs().forEach((el) => { (g[el.type + ':' + (el.name || '_')] ||= []).push(el); });
    return Object.values(g);
  };
  const labelOf = (el) => (el.closest('label')?.innerText || el.parentElement?.innerText || el.value || '').trim();
  const check = async (el) => {
    if (el.checked) return true;
    el.click();                                              // cách 1: bấm vào ô
    if (!el.checked) el.closest('label')?.click();           // cách 2: bấm vào chữ bên cạnh
    if (!el.checked && el.id) document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.click();
    if (!el.checked) {                                       // cách 3: đặt trực tiếp
      el.checked = true;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    await new Promise((r) => setTimeout(r, 100));
    return el.checked;
  };
  const chosen = [];
  const pickChoices = async () => {
    for (const g of groupsOf()) {
      if (g.some((el) => el.checked)) continue;
      // Checkbox lẻ không bắt buộc (vd. nhận tin khuyến mãi) thì bỏ qua
      if (g[0].type === 'checkbox' && g.length === 1 && !g[0].required) continue;
      const first = g.find((el) => !el.disabled) || g[0];
      if (await check(first)) chosen.push(labelOf(first));
    }
    form.querySelectorAll('select').forEach((sel) => {
      if (sel.value) return;
      const opt = [...sel.options].find((o) => o.value && !o.disabled);
      if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); chosen.push(opt.text.trim()); }
    });
  };
  // Các lựa chọn có thể được LadiPage dựng chậm → chờ tối đa 3 giây cho chúng xuất hiện
  for (let t = 0; t < 10 && !choiceInputs().length && !form.querySelector('select'); t++) {
    await new Promise((r) => setTimeout(r, 300));
  }
  await pickChoices();

  const missing = [];
  if (f.name) setVal(f.name, row.name); else if (row.name) missing.push('ô Tên');
  if (f.phone) setVal(f.phone, row.phone); else missing.push('ô SĐT');
  if (f.address) setVal(f.address, row.address); else if (row.address) missing.push('ô Địa chỉ');

  // Ô bắt buộc khác còn trống (form có thể từ chối)
  const emptyRequired = [...form.querySelectorAll('[required]')]
    .filter((el) => !['checkbox', 'radio', 'hidden'].includes(el.type) && !String(el.value).trim())
    .map((el) => el.placeholder || el.name);

  const btn = form.querySelector('button[type=submit], input[type=submit], .ladi-button')
    || form.querySelector('button');
  await new Promise((r) => setTimeout(r, 300));
  // Kiểm tra lại ngay trước khi gửi: còn lựa chọn nào trình duyệt báo thiếu thì chọn lại
  await pickChoices();
  for (const el of form.querySelectorAll('input[type=radio]:invalid, input[type=checkbox]:invalid')) {
    if (await check(el)) chosen.push(labelOf(el));
  }
  const stillInvalid = [...form.querySelectorAll('input[type=radio]:invalid, input[type=checkbox]:invalid')];
  if (btn) btn.click(); else if (form.requestSubmit) form.requestSubmit(); else form.submit();

  // Theo dõi kết quả: form được xoá trắng / có thông báo thành công
  const start = Date.now();
  const phoneEl = f.phone || f.name;
  const successRe = /cam on|thanh cong|thank you|da gui|da nhan/;
  const before = norm(document.body.innerText);
  while (Date.now() - start < waitMs) {
    await new Promise((r) => setTimeout(r, 300));
    if (phoneEl && !phoneEl.value) break;
    const now = norm(document.body.innerText);
    if (now !== before && successRe.test(now) && !successRe.test(before)) break;
  }
  const note = [chosen.length && 'đã chọn: ' + [...new Set(chosen)].map((x) => x.slice(0, 40)).join(' | '),
    stillInvalid.length && 'KHÔNG chọn được lựa chọn bắt buộc',
    missing.length && 'thiếu ' + missing.join(', '),
    emptyRequired.length && 'ô bắt buộc trống: ' + emptyRequired.join(', ')].filter(Boolean).join('; ');
  const cleared = phoneEl && !phoneEl.value;
  const msgShown = successRe.test(norm(document.body.innerText)) && !successRe.test(before);
  if (cleared || msgShown) return { status: 'OK', note };
  return { status: 'KHÔNG RÕ', note: note || 'form không xoá sau khi gửi – kiểm tra lại' };
}
