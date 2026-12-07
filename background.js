// Điều khiển: mở landing page, điền từng dòng vào form, bấm gửi, ghi kết quả.
let stopFlag = false;
let running = false;
let jobTabId = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'start' && !running) runJob(msg.url, msg.rows, msg.delay, msg.gapMin ?? 0, msg.gapMax ?? 0);
  if (msg.type === 'stop') stopJob();
});

// Dừng ngay: đóng tab đang chạy để cắt dòng đang gửi dở
async function stopJob() {
  stopFlag = true;
  if (jobTabId !== null) chrome.tabs.remove(jobTabId).catch(() => {});
  if (!running) {
    // Service worker có thể đã khởi động lại → job trong storage bị kẹt "đang chạy"
    const { job } = await chrome.storage.local.get('job');
    if (job?.running) { job.running = false; await chrome.storage.local.set({ job }); }
  }
}

// Người dùng tự đóng tab đang chạy cũng coi như bấm Dừng
chrome.tabs.onRemoved.addListener((id) => { if (id === jobTabId) stopFlag = true; });

function waitTabComplete(tabId, timeout = 30000) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(t); chrome.tabs.onUpdated.removeListener(onUpd); resolve(); };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const t = setTimeout(done, timeout);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.get(tabId).then((tab) => { if (tab.status === 'complete') done(); }).catch(done);
  });
}

async function runJob(url, rows, delaySec, gapMin, gapMax) {
  running = true;
  stopFlag = false;
  // Giữ service worker sống trong lúc chạy
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
  const job = { running: true, total: rows.length, results: [], url };
  await chrome.storage.local.set({ job });

  let tab;
  try {
    tab = await chrome.tabs.create({ url: 'about:blank', active: true });
    jobTabId = tab.id;
    for (const [i, row] of rows.entries()) {
      if (stopFlag) break;
      if (i > 0) {
        // Giãn cách ngẫu nhiên giữa 2 dòng; vẫn dừng được giữa chừng
        const gapMs = (gapMin + Math.random() * (gapMax - gapMin)) * 1000;
        job.nextAt = Date.now() + gapMs;
        await chrome.storage.local.set({ job });
        while (!stopFlag && Date.now() < job.nextAt) await sleep(250);
        job.nextAt = null;
        if (stopFlag) break;
      }
      const res = await submitOne(tab.id, url, row, delaySec * 1000);
      if (stopFlag) break; // dòng đang dở bị cắt ngang → không ghi kết quả
      job.results.push({ ...row, ...res });
      await chrome.storage.local.set({ job });
    }
  } catch (e) {
    if (!stopFlag) job.results.push({ name: '', phone: '', address: '', status: 'LỖI', note: 'Dừng: ' + e.message });
  } finally {
    clearInterval(keepAlive);
    jobTabId = null;
    job.running = false;
    running = false;
    await chrome.storage.local.set({ job });
  }
}

async function submitOne(tabId, url, row, waitMs) {
  await chrome.tabs.update(tabId, { url });
  await sleep(300);
  await waitTabComplete(tabId);
  await sleep(1500); // chờ script LadiPage khởi tạo form

  let result;
  try {
    const [inj] = await chrome.scripting.executeScript({
      target: { tabId },
      func: fillAndSubmit,
      args: [row, waitMs],
    });
    result = inj?.result;
  } catch (e) {
    result = null; // trang chuyển hướng giữa chừng → kiểm tra URL bên dưới
  }

  if (!result || result.status === 'NAVIGATED') {
    await sleep(1000);
    const t = await chrome.tabs.get(tabId);
    const moved = t.url && stripHash(t.url) !== stripHash(url);
    return moved
      ? { status: 'OK', note: 'chuyển tới ' + t.url }
      : { status: 'KHÔNG RÕ', note: 'không xác nhận được kết quả' };
  }
  return result;
}

const stripHash = (u) => u.split('#')[0].replace(/\/$/, '');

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
