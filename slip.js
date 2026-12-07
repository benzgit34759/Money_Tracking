'use strict';
/* Batch slip import: pick all slip images at once, OCR amount + date + recipient offline,
   then set account/category per slip (or several at once), review, save. Uses globals from app.js. */

const SL = { items: [], seq: 0, worker: null, workerP: null, queue: [], busy: false, status: '', bulkCat: '', bulkAcc: '' };

/* ---------- OCR engine (Tesseract.js, all files served locally) ---------- */
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = Object.assign(document.createElement('script'), { src, onload: res, onerror: () => rej(new Error('โหลด ' + src + ' ไม่ได้')) });
    document.head.appendChild(s);
  });
}
function getWorker() {
  if (SL.workerP) return SL.workerP;
  SL.workerP = (async () => {
    if (!window.Tesseract) await loadScript('vendor/tesseract/tesseract.min.js');
    const abs = (p) => new URL(p, location.href).href;
    setSlipStatus('กำลังเตรียมตัวอ่านสลิป (ครั้งแรกอาจใช้เวลาสักครู่)…');
    const w = await Tesseract.createWorker(['tha', 'eng'], 1, {
      workerPath: abs('vendor/tesseract/worker.min.js'),
      corePath: abs('vendor/tesseract/core'),
      langPath: abs('vendor/tesseract/lang'),
      gzip: true,
    });
    SL.worker = w;
    setSlipStatus('');
    return w;
  })().catch((e) => { SL.workerP = null; setSlipStatus('เตรียมตัวอ่านสลิปไม่สำเร็จ: ' + e.message); throw e; });
  return SL.workerP;
}
function setSlipStatus(msg) { SL.status = msg; const el = $('#slipStatus'); if (el) el.textContent = msg; }

async function fileHash(file) {
  try {
    const buf = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return `f:${file.name}:${file.size}:${file.lastModified}`;
  }
}

async function pumpQueue() {
  if (SL.busy) return;
  SL.busy = true;
  try {
    while (SL.queue.length) {
      const it = SL.queue.shift();
      if (!findItem(it.id)) continue; // removed meanwhile
      it.status = 'reading';
      updateItem(it);
      try {
        const w = await getWorker();
        const { data } = await w.recognize(it.file);
        const r = SlipParse.parse(data.text);
        it.ocrText = r.text;
        if (r.amount != null && it.amount === '') it.amount = String(r.amount);
        if (r.date && !it.dateTouched) { it.date = r.date; it.dateSrc = 'slip'; }
        if (r.payee && !it.payeeTouched) { it.payee = r.payee; applyGuess(it); }
        it.status = r.amount != null ? 'done' : 'noamount';
      } catch (e) {
        it.status = 'error';
        it.error = e.message;
      }
      checkDup(it);
      updateItem(it);
      updateSlipFooter();
    }
  } finally {
    SL.busy = false;
  }
}

/* ---------- model helpers ---------- */
function findItem(id) { return SL.items.find((x) => x.id === id) || null; }

function checkDup(it) {
  const amt = evalAmount(it.amount);
  const sameFile = S.tx.find((t) => t.slipHash && t.slipHash === it.hash) ||
    SL.items.some((x) => x !== it && x.hash === it.hash && x.id < it.id);
  const signedAmt = it.mode === 'expense' ? -amt : amt;
  const similar = !sameFile && amt > 0 && S.tx.find((t) => t.account === it.account && t.date === it.date && r2(t.amount) === r2(signedAmt));
  const prev = it.dup;
  it.dup = sameFile ? 'same' : similar ? 'similar' : '';
  if (it.dup && it.dup !== prev && !it.includeTouched) it.include = false;
  if (!it.dup && prev && !it.includeTouched) it.include = true;
}

/** Same person? Exact match, or one name is a cut-off of the other (slips often shorten the surname). */
function sameKey(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  return s.length >= 4 && l.startsWith(s);
}

/** Latest expense paid to this recipient (matched on the saved recipient, or the note for older entries). */
function lastTxForPayee(payee) {
  const k = SlipParse.payeeKey(payee);
  if (k.length < 3) return null;
  const types = categoryTypes();
  let best = null;
  for (const t of S.tx) {
    if (t.amount >= 0 || SPECIAL.has(t.category) || types[t.category] !== 'expense') continue;
    if (!sameKey(k, SlipParse.payeeKey(t.payee)) && !sameKey(k, SlipParse.payeeKey(t.note))) continue;
    if (!best || t.date > best.date || (t.date === best.date && t.id > best.id)) best = t;
  }
  return best;
}

/** Pre-fill the category from the recipient's latest entry, unless the user picked one. */
function applyGuess(it) {
  if (it.catTouched) return;
  const t = it.mode === 'expense' ? lastTxForPayee(it.payee) : null;
  if (t) { it.category = t.category; it.catSrc = 'guess'; it.guessDate = t.date; }
  else if (it.catSrc === 'guess') { it.category = ''; it.catSrc = ''; }
}

async function addFiles(files) {
  const last = SL.items[SL.items.length - 1];
  const account = last?.account || S.meta.lastAccount || activeAccounts()[0]?.name || '';
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    const it = {
      id: ++SL.seq, file, url: URL.createObjectURL(file), hash: await fileHash(file),
      amount: '', date: isoDate(new Date(file.lastModified || Date.now())), dateSrc: 'file',
      payee: '', account, mode: 'expense', category: '', catSrc: '',
      note: '', include: true, sel: false, status: 'queued', dup: '',
    };
    SL.items.push(it);
    checkDup(it);
    SL.queue.push(it);
  }
  renderSlipItems();
  pumpQueue();
}

/* ---------- view ---------- */
function renderSlip(v) {
  v.innerHTML = `<div id="slipView">
    <p class="muted small" style="margin:0 4px 10px">เลือกภาพสลิปทั้งหมดได้ในครั้งเดียว แอปจะอ่าน <b>ยอดเงิน</b> <b>วันที่</b> และ <b>ชื่อผู้รับ</b> ให้ (ในเครื่อง ไม่ต้องต่อเน็ต)
      ถ้าเคยจ่ายให้ผู้รับคนนี้ จะเดาหมวดจากรายการล่าสุดให้ ตรวจ/แก้หมวดและบัญชีของแต่ละสลิป แล้วกดบันทึกครั้งเดียว</p>
    <div id="slipStatus" class="muted small" style="margin:0 4px 8px">${esc(SL.status)}</div>
    <label class="btn primary slip-pick">+ เลือกภาพสลิป (เลือกได้หลายภาพ)<input type="file" accept="image/*" multiple hidden data-slipfiles></label>
    <div id="slipBulk" class="card slip-bulk"></div>
    <ul id="slipList" class="list slip-items card"></ul>
    <div class="slip-footer card" id="slipFooter"></div>
  </div>`;
  renderSlipItems();
  getWorker().catch(() => {}); // warm up while the user picks images
}

function accOptions(sel) {
  const accs = activeAccounts().map((a) => a.name);
  if (sel && !accs.includes(sel)) accs.unshift(sel);
  return accs.map((a) => `<option value="${esc(a)}" ${a === sel ? 'selected' : ''}>${esc(a)}</option>`).join('');
}
function catOptions(cats, sel) {
  return cats.map((c) => `<option value="${esc(c)}" ${c === sel ? 'selected' : ''}>${esc(catLabel(c))}</option>`).join('');
}

function renderSlipItems() {
  const list = $('#slipList');
  if (!list) return;
  list.innerHTML = SL.items.map(itemHtml).join('');
  list.classList.toggle('hidden', !SL.items.length);
  renderBulk();
  updateSlipFooter();
}

function renderBulk() {
  const b = $('#slipBulk');
  if (!b) return;
  const n = SL.items.length, sel = SL.items.filter((x) => x.sel).length;
  b.classList.toggle('hidden', n < 2);
  if (n < 2) return;
  const types = categoryTypes();
  if (SL.bulkCat && !types[SL.bulkCat]) SL.bulkCat = '';
  b.innerHTML = `
    <div class="row" style="justify-content:space-between"><b>ตั้งหลายสลิปพร้อมกัน</b><span class="muted small">เลือกแล้ว ${sel}/${n}</span></div>
    <div class="row" style="gap:6px;margin:8px 0;flex-wrap:wrap">
      <button class="btn sm" data-slip="sel-all">เลือกทั้งหมด</button>
      <button class="btn sm" data-slip="sel-nocat">เฉพาะที่ยังไม่มีหมวด</button>
      <button class="btn sm" data-slip="sel-none" ${sel ? '' : 'disabled'}>ล้างที่เลือก</button>
    </div>
    <div class="slip-head">
      <select data-bulk="category" aria-label="หมวด"><option value="">— หมวด —</option>
        <optgroup label="รายจ่าย">${catOptions(catsFor('expense'), SL.bulkCat)}</optgroup>
        <optgroup label="รายรับ">${catOptions(catsFor('income'), SL.bulkCat)}</optgroup></select>
      <select data-bulk="account" aria-label="บัญชี"><option value="">— บัญชีเดิม —</option>${accOptions(SL.bulkAcc)}</select>
      <button class="btn primary" data-slip="bulk-apply" ${sel && (SL.bulkCat || SL.bulkAcc) ? '' : 'disabled'}>ใช้กับ ${sel} สลิปที่เลือก</button>
    </div>`;
}

const STATUS_TXT = { queued: 'รออ่าน…', reading: 'กำลังอ่าน…', done: '', noamount: 'อ่านยอดไม่ได้ — กรอกเอง', error: 'อ่านไม่สำเร็จ — กรอกเอง' };
function itemHtml(it) {
  const warn = it.dup === 'same' ? 'สลิปนี้เคยบันทึกแล้ว' : it.dup === 'similar' ? 'มีรายการยอดและวันเดียวกันอยู่แล้ว — อาจซ้ำ' : '';
  const cats = catsFor(it.mode, it.account);
  if (it.category && !cats.includes(it.category)) cats.unshift(it.category);
  const hint = it.catSrc === 'guess' ? `เดาหมวดจากรายการล่าสุดของผู้รับนี้ (${dateLabel(it.guessDate)})` : '';
  const read = it.status === 'done' || it.status === 'noamount';
  return `<li class="slip-item ${it.include ? '' : 'off'} ${it.sel ? 'sel' : ''}" data-iid="${it.id}">
    <div class="slip-thumb">
      <img src="${it.url}" alt="สลิป" data-slip="zoom">
      <label class="check slip-selbox" data-part="sel"><input type="checkbox" data-if="sel" ${it.sel ? 'checked' : ''}> เลือก</label>
    </div>
    <div class="slip-fields">
      <div class="row" data-part="amt">
        <input class="slip-amt" data-if="amount" inputmode="decimal" placeholder="ยอดเงิน" value="${esc(it.amount)}">
        <input type="date" data-if="date" value="${it.date}">
      </div>
      <div class="row" data-part="payee"><input data-if="payee" placeholder="${it.status === 'queued' || it.status === 'reading' ? 'กำลังอ่านชื่อผู้รับ…' : 'ชื่อผู้รับ (ไม่บังคับ)'}" value="${esc(it.payee)}"></div>
      <div class="row" data-part="acc">
        <select data-if="account" aria-label="บัญชี">${accOptions(it.account)}</select>
        <div class="seg"><button data-imode="expense" class="${it.mode === 'expense' ? 'on' : ''}">จ่าย</button><button data-imode="income" class="${it.mode === 'income' ? 'on' : ''}">รับ</button></div>
      </div>
      <div class="row" data-part="cat">
        <select data-if="category" class="${it.category ? '' : 'need'}" aria-label="หมวด"><option value="">— เลือกหมวด —</option>${catOptions(cats, it.category)}</select>
      </div>
      <div class="row" data-part="note">
        <input data-if="note" placeholder="โน้ต (ไม่บังคับ)" value="${esc(it.note)}">
        <label class="check" style="margin:0;flex:none"><input type="checkbox" data-if="include" ${it.include ? 'checked' : ''}> ลง</label>
        <button class="btn sm" data-slip="del-item" aria-label="เอาออก" style="flex:none">✕</button>
      </div>
      <div class="small" data-part="status"><span class="muted">${STATUS_TXT[it.status] || ''}${read && it.dateSrc === 'file' ? ' วันที่จากไฟล์ภาพ ตรวจอีกครั้ง' : ''}</span>
        ${hint ? `<span class="muted">${hint}</span>` : ''}
        ${warn ? `<span class="warn-txt">${warn}</span>` : ''}</div>
    </div>
  </li>`;
}

function updateItem(it) {
  const el = $(`[data-iid="${it.id}"]`);
  if (!el) return;
  const tmp = document.createElement('ul');
  tmp.innerHTML = itemHtml(it);
  const fresh = tmp.firstElementChild;
  if (!el.contains(document.activeElement)) return el.replaceWith(fresh);
  // don't clobber what the user is typing: refresh every part except the focused one
  $$('[data-part]', el).forEach((p) => {
    if (!p.contains(document.activeElement)) p.replaceWith(fresh.querySelector(`[data-part="${p.dataset.part}"]`));
  });
  el.className = fresh.className;
}

function readyItems() {
  return SL.items
    .map((it) => ({ it, a: evalAmount(it.amount) }))
    .filter(({ it, a }) => it.include && a > 0 && it.date && it.account && it.category);
}

function updateSlipFooter() {
  const f = $('#slipFooter');
  if (!f) return;
  const all = SL.items.length;
  const pending = SL.items.filter((x) => x.status === 'queued' || x.status === 'reading').length;
  const noCat = SL.items.filter((x) => x.include && !x.category).length;
  const ready = readyItems();
  const total = ready.reduce((s, r) => s + (r.it.mode === 'expense' ? -r.a : r.a), 0);
  f.innerHTML = `<div class="grow small">${ready.length}/${all} รายการพร้อมบันทึก${pending ? ` · กำลังอ่าน ${pending}` : ''}${noCat ? ` · <span class="warn-txt">ยังไม่มีหมวด ${noCat}</span>` : ''}<br><b class="${total < 0 ? 'neg' : 'pos'}">${signed(total)}</b></div>
    <button class="btn primary" data-slip="save" ${ready.length ? '' : 'disabled'}>บันทึก ${ready.length || ''} รายการ</button>`;
  f.classList.toggle('hidden', !all);
}

async function saveSlips() {
  const ready = readyItems();
  if (!ready.length) return;
  const add = ready.map(({ it, a }) => {
    const t = {
      id: nextId(), note: it.note.trim(), amount: it.mode === 'expense' ? -a : a, category: it.category,
      account: it.account, date: it.date, exclude: false, slipHash: it.hash,
    };
    if (it.payee.trim()) t.payee = it.payee.trim();
    return t;
  });
  await saveTx(add);
  const saved = new Set(ready.map((r) => r.it));
  saved.forEach((x) => URL.revokeObjectURL(x.url));
  SL.items = SL.items.filter((x) => !saved.has(x));
  setMeta('lastAccount', ready[0].it.account);
  toast(`บันทึก ${add.length} รายการแล้ว`);
  if (!SL.items.length) go('home'); else render();
}

/* ---------- events ---------- */
const inSlip = (el) => el && el.closest && el.closest('#slipView');

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-slip],[data-imode]');
  if (!el || !inSlip(el)) return;
  const iEl = el.closest('[data-iid]');
  const it = iEl && findItem(+iEl.dataset.iid);
  if (el.dataset.imode && it) {
    if (it.mode === el.dataset.imode) return;
    it.mode = el.dataset.imode;
    if (it.category && categoryTypes()[it.category] !== it.mode) { it.category = ''; it.catSrc = ''; it.catTouched = false; }
    applyGuess(it);
    checkDup(it);
    updateItem(it);
    return updateSlipFooter();
  }
  switch (el.dataset.slip) {
    case 'sel-all': SL.items.forEach((x) => (x.sel = true)); return renderSlipItems();
    case 'sel-nocat': SL.items.forEach((x) => (x.sel = !x.category)); return renderSlipItems();
    case 'sel-none': SL.items.forEach((x) => (x.sel = false)); return renderSlipItems();
    case 'bulk-apply': {
      const type = SL.bulkCat && categoryTypes()[SL.bulkCat];
      const sel = SL.items.filter((x) => x.sel);
      for (const x of sel) {
        if (SL.bulkAcc) x.account = SL.bulkAcc;
        if (SL.bulkCat) { x.mode = type; x.category = SL.bulkCat; x.catSrc = 'user'; x.catTouched = true; }
        x.sel = false;
        checkDup(x);
      }
      toast(`ตั้งให้ ${sel.length} สลิปแล้ว`);
      return renderSlipItems();
    }
    case 'del-item':
      URL.revokeObjectURL(it.url);
      SL.items = SL.items.filter((x) => x !== it);
      SL.items.forEach(checkDup); // a same-file twin may no longer be a duplicate
      return renderSlipItems();
    case 'zoom':
      return openModal(`<img src="${it.url}" style="width:100%;border-radius:10px" alt="สลิป">
        ${it.ocrText ? `<details class="small muted" style="margin-top:8px"><summary>ข้อความที่อ่านได้</summary><pre style="white-space:pre-wrap">${esc(it.ocrText)}</pre></details>` : ''}
        <div class="btns"><button class="btn" data-act="close">ปิด</button></div>`);
    case 'save': return saveSlips();
  }
});

document.addEventListener('change', (e) => {
  const t = e.target;
  if (!inSlip(t)) return;
  if (t.matches('[data-slipfiles]')) { const files = [...t.files]; t.value = ''; return addFiles(files); }
  if (t.dataset.bulk) { SL.bulkCat = t.dataset.bulk === 'category' ? t.value : SL.bulkCat; SL.bulkAcc = t.dataset.bulk === 'account' ? t.value : SL.bulkAcc; return renderBulk(); }
  const iEl = t.closest('[data-iid]');
  const it = iEl && findItem(+iEl.dataset.iid);
  const f = t.dataset.if;
  if (!it || !f) return;
  if (f === 'include') { it.include = t.checked; it.includeTouched = true; iEl.classList.toggle('off', !it.include); }
  else if (f === 'sel') { it.sel = t.checked; iEl.classList.toggle('sel', it.sel); return renderBulk(); }
  else if (f === 'category') { it.category = t.value; it.catSrc = t.value ? 'user' : ''; it.catTouched = !!t.value; if (!t.value) applyGuess(it); updateItem(it); }
  else if (f === 'payee') { it.payee = t.value; it.payeeTouched = true; applyGuess(it); updateItem(it); }
  else {
    it[f] = t.value;
    if (f === 'date') { it.dateTouched = true; it.dateSrc = 'user'; }
    if (f !== 'note') { checkDup(it); updateItem(it); }
  }
  updateSlipFooter();
});

document.addEventListener('input', (e) => {
  const t = e.target, f = t.dataset && t.dataset.if;
  if (!inSlip(t) || !f || !['amount', 'date', 'note'].includes(f)) return;
  const it = findItem(+t.closest('[data-iid]').dataset.iid);
  if (it) { it[f] = t.value; updateSlipFooter(); }
});
