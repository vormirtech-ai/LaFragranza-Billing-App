/* La Fragranza Billing — web app (Supabase). */
(() => {
'use strict';
/* ================= utilities ================= */
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const rs = n => '₹' + (Math.round((+n || 0) * 100) / 100).toLocaleString('en-IN', {maximumFractionDigits: 2});
const pad = n => String(n).padStart(2, '0');
const dkey = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const dayStart = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const fdt = ts => { const d = new Date(ts); return d.toLocaleDateString('en-IN', {day:'2-digit', month:'short', year:'numeric'}) + ', ' + d.toLocaleTimeString('en-IN', {hour:'numeric', minute:'2-digit'}); };
const toast = t => { const e = $('#toast'); e.textContent = t; e.classList.add('on'); clearTimeout(e._t); e._t = setTimeout(() => e.classList.remove('on'), 2600); };
const ls = {get(k, d){ try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch(e){ return d; } }, set(k, v){ try { localStorage.setItem(k, JSON.stringify(v)); } catch(e){} }};
const r2 = n => Math.round(n * 100) / 100;

const M = $('#m'), MB = $('#mb');
const open = h => { MB.innerHTML = h; M.classList.add('on'); document.body.style.overflow = 'hidden'; };
const close = () => { M.classList.remove('on'); document.body.style.overflow = ''; };
M.addEventListener('click', e => { if (e.target === M) close(); });
const ask = (msg, ok = 'Delete', cls = 'dang') => new Promise(r => {
  open(`<h2>Are you sure?</h2><p>${esc(msg)}</p><div class="acts"><button class="ghost" id="no">Cancel</button><button class="${cls}" id="yes">${esc(ok)}</button></div>`);
  $('#no').onclick = () => { close(); r(false); }; $('#yes').onclick = () => { close(); r(true); };
});
function download(name, text, type) {
  const u = URL.createObjectURL(new Blob([text], {type}));
  const a = document.createElement('a'); a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 4000);
}

/* ================= connection ================= */
const cfg = (() => { const c = window.LF_CONFIG || {}; const l = ls.get('lf_cfg', {}); return {url: (c.url || l.url || '').trim(), key: (c.anonKey || l.key || '').trim()}; })();
const show = id => { ['#boot', '#setupScr', '#loginScr', '#app'].forEach(s => $(s).classList.toggle('hide', s !== id)); };
$('#setupForm').onsubmit = e => { e.preventDefault(); ls.set('lf_cfg', {url: $('#cfgUrl').value.trim().replace(/\/+$/, ''), key: $('#cfgKey').value.trim()}); location.reload(); };
$('#resetCfg').onclick = e => { e.preventDefault(); if (window.LF_CONFIG && window.LF_CONFIG.url) return toast('Connection is set in config.js'); ls.set('lf_cfg', {}); location.reload(); };
if (!cfg.url || !cfg.key) { show('#setupScr'); return; }
const sb = window.supabase.createClient(cfg.url, cfg.key, {auth: {persistSession: true, autoRefreshToken: true}});

/* ================= state ================= */
let me = null, isAdmin = false, SET = {}, P = [], unseen = [], chan = null;
let cart = [], editBill = null, cat = 'All', discType = 'amt', pay = 'Cash', shelfN = 60;

/* ================= auth ================= */
$('#loginForm').onsubmit = async e => {
  e.preventDefault(); const b = $('#lgBtn'); b.disabled = true; $('#lgErr').textContent = '';
  let u = $('#lgUser').value.trim().toLowerCase(); if (!u.includes('@')) u += '@lafragranza.app';
  const {error} = await sb.auth.signInWithPassword({email: u, password: $('#lgPass').value});
  b.disabled = false;
  if (error) { $('#lgErr').textContent = /invalid/i.test(error.message) ? 'Wrong username or password' : error.message; return; }
  start();
};
async function logout() { try { if (chan) await sb.removeChannel(chan); await sb.auth.signOut(); } catch(e){} location.reload(); }

async function start() {
  const {data: {session}} = await sb.auth.getSession();
  if (!session) { show('#loginScr'); return; }
  const {data: prof, error} = await sb.from('profiles').select('*').eq('id', session.user.id).maybeSingle();
  if (error || !prof) { show('#loginScr'); $('#lgErr').textContent = error ? error.message : 'This login has no profile. Run the setup SQL again in Supabase.'; return; }
  me = prof; isAdmin = prof.role === 'admin';
  document.querySelectorAll('.admin-only').forEach(x => x.classList.toggle('hide', !isAdmin));
  $('#whoTxt').textContent = (isAdmin ? 'Admin' : 'Shop') + ' login' + (prof.name && !/^(admin|shop)$/i.test(prof.name) ? ' · ' + prof.name : '');
  show('#app');
  await Promise.all([loadSettings(), loadProducts()]);
  renderTop(); renderBill(); live();
  if (isAdmin) { loadUnseen(); renderToday(); setupSW(); }
  const h = location.hash.match(/^#bill-(.+)/); if (h) { history.replaceState(null, '', location.pathname); openBillById(h[1]); }
}

/* ================= data ================= */
async function loadSettings() { const {data} = await sb.from('settings').select('data').eq('id', 1).maybeSingle(); SET = (data && data.data) || {}; }
async function loadProducts() {
  let all = [], from = 0;
  for (;;) { const {data, error} = await sb.from('products').select('*').order('name').range(from, from + 999); if (error) { toast(error.message); break; } all = all.concat(data); if (data.length < 1000) break; from += 1000; }
  P = all;
}
const S = k => SET[k] ?? ({shop:'LA FRAGRANZA', prefix:'LF-', sizes:'30,40,60', cc:'91', footer:'Thank you for shopping with La Fragranza!', gst:0, gmodel:'gemini-flash-latest'}[k] ?? '');
const priceLock = () => !isAdmin && !SET.cashierPrice;
function live() {
  chan = sb.channel('lf-live')
    .on('postgres_changes', {event: 'INSERT', schema: 'public', table: 'bills'}, p => onNewBill(p.new))
    .on('postgres_changes', {event: '*', schema: 'public', table: 'products'}, () => { clearTimeout(live._p); live._p = setTimeout(async () => { await loadProducts(); refreshView(); }, 800); })
    .on('postgres_changes', {event: 'UPDATE', schema: 'public', table: 'settings'}, p => { SET = p.new.data || {}; renderTop(); refreshView(); })
    .subscribe();
}
document.addEventListener('visibilitychange', async () => { if (document.visibilityState === 'visible' && me) { await Promise.all([loadSettings(), loadProducts()]); refreshView(); if (isAdmin) { loadUnseen(); renderToday(); } } });

/* ================= tabs ================= */
let cur = 'bill';
const views = {bill: renderBill, history: () => loadHist(true), products: renderProds, reports: renderRep, ai: renderAI, settings: renderSet};
function tab(t) {
  if (!isAdmin && ['products', 'reports', 'settings'].includes(t)) t = 'bill';
  cur = t; document.querySelectorAll('.view').forEach(v => v.classList.toggle('on', v.id === 'v-' + t));
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  views[t](); scrollTo(0, 0); updBar();
}
const refreshView = () => { if (cur === 'bill') renderBill(); else if (cur === 'products') renderProds(); else if (cur === 'ai') renderAI(); };
$('#nav').onclick = e => { const b = e.target.closest('button'); if (b) tab(b.dataset.tab); };
$('#meBtn').onclick = () => {
  open(`<h2>${esc(me.name || me.email)}</h2><p class="mut">${isAdmin ? 'Admin' : 'Shop'} login · ${esc(me.email)}</p><div class="acts"><button class="ghost" id="no">Close</button><button class="dang" id="lo">Sign out</button></div>`);
  $('#no').onclick = close; $('#lo').onclick = logout;
};
function renderTop() { $('#shopName').textContent = S('shop'); }
async function renderToday() {
  const {data} = await sb.from('bills').select('total').gte('created_at', dayStart(new Date()).toISOString());
  $('#todayTot').textContent = rs((data || []).reduce((a, b) => a + +b.total, 0));
}

/* ================= money ================= */
function calc(items, dt, dv) {
  const sub = r2(items.reduce((a, l) => a + l.qty * l.price, 0));
  const v = Math.max(0, +dv || 0);
  const disc = r2(dt === 'pct' ? sub * Math.min(v, 100) / 100 : Math.min(v, sub));
  const gp = +S('gst') || 0, gst = r2((sub - disc) * gp / 100);
  return {sub, disc, gstPct: gp, gst, total: r2(sub - disc + gst)};
}

/* ================= NEW BILL ================= */
const label = p => [p.brand, p.inspired].filter(Boolean).join(' · ');
const hasPrice = p => p.sizes.some(s => +s.price > 0);
function renderBill() {
  const act = P.filter(p => p.active !== false);
  const cats = ['All', ...[...new Set(act.map(p => p.brand || p.category || 'Other'))].sort()];
  if (!cats.includes(cat)) cat = 'All';
  $('#cats').innerHTML = cats.map(c => `<button class="${c === cat ? 'on' : ''}" data-c="${esc(c)}">${esc(c)}</button>`).join('');
  const q = $('#q').value.trim().toLowerCase();
  const ps = act.filter(p => (cat === 'All' || (p.brand || p.category || 'Other') === cat) && (!q || [p.name, p.brand, p.inspired, p.family].join(' ').toLowerCase().includes(q)));
  $('#shelf').innerHTML = ps.length ? ps.slice(0, shelfN).map(p => `<button class="pc" data-p="${p.id}"><span class="cat">${esc(p.brand || p.category)}</span><b>${esc(p.name)}</b><span class="ins">${esc(p.inspired || '')}</span><span class="sz">${hasPrice(p) ? p.sizes.map(s => esc(s.ml) + 'ml ' + (+s.price ? rs(s.price) : '—')).join(' · ') : '<span class="tag np">Price not set</span>'}</span></button>`).join('')
    : `<div class="empty" style="grid-column:1/-1">${P.length ? 'No perfume found.' : 'No perfumes yet.'}</div>`;
  $('#moreShelf').classList.toggle('hide', ps.length <= shelfN);
  $('#discRow').classList.toggle('hide', priceLock());
  renderCart();
}
function renderCart() {
  const lock = priceLock();
  $('#lines').innerHTML = cart.length ? cart.map((l, i) => `<div class="ln"><div><div class="nm">${esc(l.name)}</div><div class="sub">${esc(l.ml)} ml · ${lock ? rs(l.price) : `₹<input type="number" inputmode="decimal" data-pr="${i}" value="${l.price}" style="display:inline;width:80px;min-height:30px;padding:2px 6px;font-size:14px">`} each</div></div>
    <div class="r"><div class="money" style="font-weight:700">${rs(l.qty * l.price)}</div><div class="step" style="margin-top:4px"><button data-dec="${i}" aria-label="Less">−</button><b style="min-width:20px;text-align:center">${l.qty}</b><button data-inc="${i}" aria-label="More">+</button><button class="dang" data-rm="${i}" aria-label="Remove">✕</button></div></div></div>`).join('')
    : `<div class="empty">Tap a perfume to add it to the bill.</div>`;
  const c = calc(cart, discType, lock ? 0 : $('#disc').value);
  $('#tots').innerHTML = `<div class="t"><span>Subtotal</span><span class="money">${rs(c.sub)}</span></div>${c.disc ? `<div class="t"><span>Discount</span><span class="money">−${rs(c.disc)}</span></div>` : ''}${c.gstPct ? `<div class="t"><span>GST ${c.gstPct}%</span><span class="money">${rs(c.gst)}</span></div>` : ''}<div class="t g"><span>Total</span><span class="money">${rs(c.total)}</span></div>`;
  const n = cart.reduce((a, l) => a + l.qty, 0);
  $('#cartCount').textContent = n ? n + ' item' + (n > 1 ? 's' : '') : '';
  $('#editBanner').classList.toggle('hide', !editBill); if (editBill) $('#editNo').textContent = editBill.no;
  $('#saveBill').textContent = editBill ? 'Save changes' : 'Save & share bill';
  updBar();
}
function updBar() {
  const on = cur === 'bill' && cart.length, n = cart.reduce((a, l) => a + l.qty, 0);
  $('#bar').classList.toggle('show', !!on); document.body.classList.toggle('hasbar', !!on && innerWidth <= 820);
  $('#barTxt').textContent = `${n} item${n > 1 ? 's' : ''} · ${rs(calc(cart, discType, priceLock() ? 0 : $('#disc').value).total)}`;
}
$('#barBtn').onclick = () => $('#slip').scrollIntoView({behavior: 'smooth'});
$('#q').oninput = () => { shelfN = 60; renderBill(); };
$('#moreShelf').onclick = () => { shelfN += 60; renderBill(); };
$('#cats').onclick = e => { const b = e.target.closest('button'); if (b) { cat = b.dataset.c; shelfN = 60; renderBill(); } };
$('#shelf').onclick = e => { const b = e.target.closest('[data-p]'); if (b) pickSize(b.dataset.p); };
const pinfo = p => {
  const r = [['Inspired by', p.inspired], ['Family', p.family], ['Top', p.top], ['Heart', p.heart], ['Base', p.base], ['Best for', p.best_for], ['Lasts', p.longevity]].filter(x => x[1]);
  return (p.description || r.length) ? `<div class="info">${p.description ? `<div style="margin-bottom:4px">${esc(p.description)}</div>` : ''}${r.map(x => `<div><b>${x[0]}:</b> ${esc(x[1])}</div>`).join('')}</div>` : '';
};
function pickSize(id) {
  const p = P.find(x => x.id === id); if (!p) return; const lock = priceLock();
  let si = Math.max(0, p.sizes.findIndex(s => +s.price > 0)), qty = 1;
  const draw = () => {
    const s = p.sizes[si];
    open(`<h2>${esc(p.name)}</h2><span class="mut">${esc([p.brand, p.gender].filter(Boolean).join(' · '))}</span>${pinfo(p)}
     <label>Choose size</label><div class="szs">${p.sizes.map((z, i) => `<button data-si="${i}" class="${i === si ? 'on' : ''}"><b>${esc(z.ml)} ml</b><span>${+z.price ? rs(z.price) : 'not set'}</span></button>`).join('')}</div>
     <div class="row" style="margin-top:6px"><div class="grow"><label for="pp">Price per bottle (₹)</label><input id="pp" type="number" inputmode="decimal" value="${s ? s.price : 0}" ${lock ? 'readonly' : ''}></div><div><label>Quantity</label><div class="step"><button id="qm">−</button><b id="qv" style="min-width:28px;text-align:center;font-size:18px">${qty}</b><button id="qp">+</button></div></div></div>
     ${lock && s && !+s.price ? '<p class="mut" style="color:var(--red)">The owner has not set a price for this size yet.</p>' : ''}
     <div class="acts"><button class="ghost" id="no">Cancel</button><button class="pri" id="yes">Add to bill</button></div>`);
    MB.querySelector('.szs').onclick = e => { const b = e.target.closest('[data-si]'); if (b) { si = +b.dataset.si; draw(); } };
    $('#qm').onclick = () => { qty = Math.max(1, qty - 1); $('#qv').textContent = qty; };
    $('#qp').onclick = () => { qty++; $('#qv').textContent = qty; };
    $('#no').onclick = close;
    $('#yes').onclick = () => {
      const z = p.sizes[si]; if (!z) return; const price = lock ? +z.price : (+$('#pp').value || 0);
      if (!price) return toast('Price is not set for this size');
      const ex = cart.find(l => l.pid === p.id && +l.ml === +z.ml && l.price === price);
      if (ex) ex.qty += qty; else cart.push({pid: p.id, name: p.name, ml: +z.ml, qty, price});
      close(); renderCart(); toast(`${p.name} ${z.ml}ml added`);
    };
  };
  if (!p.sizes.length) return toast('No sizes for this perfume'); draw();
}
$('#lines').onclick = e => { const t = e.target; let i;
  if ((i = t.dataset.inc) !== undefined) cart[i].qty++; else if ((i = t.dataset.dec) !== undefined) cart[i].qty = Math.max(1, cart[i].qty - 1); else if ((i = t.dataset.rm) !== undefined) cart.splice(i, 1); else return; renderCart(); };
$('#lines').onchange = e => { const i = e.target.dataset.pr; if (i !== undefined && !priceLock()) { cart[i].price = Math.max(0, +e.target.value || 0); renderCart(); } };
$('#disc').oninput = renderCart;
const segs = (id, set) => { $(id).onclick = e => { const b = e.target.closest('button'); if (!b) return; $(id).querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); set(b.dataset.v); renderCart(); }; };
segs('#discType', v => discType = v); segs('#pay', v => pay = v);
const setSeg = (id, v) => $(id).querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.v === v));
function resetBill() { cart = []; editBill = null; $('#disc').value = ''; $('#cname').value = ''; $('#cphone').value = ''; discType = 'amt'; pay = 'Cash'; setSeg('#discType', 'amt'); setSeg('#pay', 'Cash'); renderCart(); }
$('#clearBill').onclick = async () => { if (!cart.length || await ask('Clear this bill?', 'Clear')) resetBill(); };
$('#cancelEdit').onclick = e => { e.preventDefault(); resetBill(); };
const cleanPhone = v => { let d = String(v || '').replace(/\D/g, ''); if (d.length === 11 && d[0] === '0') d = d.slice(1); if (d.length === 10) d = (S('cc') || '91') + d; return d; };
$('#saveBill').onclick = async () => {
  if (!cart.length) return toast('Add at least one perfume');
  const ph = $('#cphone').value.trim(); if (ph && cleanPhone(ph).length < 11) return toast('Check the WhatsApp number');
  const row = {cust: $('#cname').value.trim() || null, phone: ph || null, items: cart.map(l => ({...l})), disc_type: discType, disc_val: priceLock() ? 0 : (+$('#disc').value || 0), pay};
  const bt = $('#saveBill'); bt.disabled = true;
  const q = editBill ? sb.from('bills').update(row).eq('id', editBill.id) : sb.from('bills').insert(row);
  const {data, error} = await q.select().single();
  bt.disabled = false;
  if (error) return toast('Not saved: ' + error.message);
  resetBill(); if (isAdmin) renderToday(); showBill(data, true);
};

/* ================= RECEIPT / SHARE ================= */
function receipt(b) {
  return `<div class="rcpt"><div class="c"><img src="logo.png" alt=""><div style="font-family:'Josefin Sans';font-size:20px;letter-spacing:.06em;font-weight:600">${esc(S('shop'))}</div>${S('addr') ? `<div style="font-size:12px">${esc(S('addr'))}</div>` : ''}${S('phone') ? `<div style="font-size:12px">Ph: ${esc(S('phone'))}</div>` : ''}${S('gstin') ? `<div style="font-size:12px">GSTIN: ${esc(S('gstin'))}</div>` : ''}</div>
  <div class="dl"></div><div style="display:flex;justify-content:space-between;font-size:13px;gap:8px"><span>Bill: <b>${esc(b.no)}</b></span><span>${fdt(b.created_at)}</span></div>
  ${b.cust || b.phone ? `<div style="font-size:13px">Customer: ${esc(b.cust || '')}${b.phone ? ' · ' + esc(b.phone) : ''}</div>` : ''}
  <table><tr><th>Item</th><th style="text-align:center">Qty</th><th style="text-align:right">Rate</th><th style="text-align:right">Amt</th></tr>${b.items.map(l => `<tr><td>${esc(l.name)}<br><small>${esc(l.ml)} ml</small></td><td style="text-align:center">${l.qty}</td><td style="text-align:right" class="money">${rs(l.price)}</td><td style="text-align:right" class="money">${rs(l.qty * l.price)}</td></tr>`).join('')}</table>
  <div class="dl"></div><div style="display:flex;justify-content:space-between"><span>Subtotal</span><span class="money">${rs(b.sub)}</span></div>
  ${+b.disc ? `<div style="display:flex;justify-content:space-between"><span>Discount${b.disc_type === 'pct' ? ' (' + (+b.disc_val) + '%)' : ''}</span><span class="money">−${rs(b.disc)}</span></div>` : ''}
  ${+b.gst_pct ? `<div style="display:flex;justify-content:space-between"><span>GST ${+b.gst_pct}%</span><span class="money">${rs(b.gst)}</span></div>` : ''}
  <div style="display:flex;justify-content:space-between;border-top:1px solid #111;margin-top:6px;padding-top:6px;font-size:18px;font-weight:700"><span>TOTAL</span><span class="money">${rs(b.total)}</span></div>
  <div style="font-size:13px">Payment: ${esc(b.pay)}</div><div class="dl"></div><div class="c" style="font-size:13px">${esc(S('footer'))}</div></div>`;
}
function waText(b) {
  const L = [`*${S('shop')}*`]; if (S('addr')) L.push(S('addr')); if (S('phone')) L.push('Ph: ' + S('phone'));
  L.push('', '*Bill No:* ' + b.no, '*Date:* ' + fdt(b.created_at)); if (b.cust) L.push('*Customer:* ' + b.cust); L.push('------------------------------');
  b.items.forEach((l, i) => L.push(`${i + 1}. ${l.name} (${l.ml} ml)`, `    ${l.qty} x ${rs(l.price)} = ${rs(l.qty * l.price)}`));
  L.push('------------------------------', 'Subtotal: ' + rs(b.sub)); if (+b.disc) L.push('Discount: -' + rs(b.disc)); if (+b.gst_pct) L.push(`GST ${+b.gst_pct}%: ${rs(b.gst)}`);
  L.push(`*Total: ${rs(b.total)}*`, 'Payment: ' + b.pay, '', S('footer')); return L.join('\n');
}
const statusTag = b => b.status === 'settled' ? '<span class="tag se">Settled</span>' : '<span class="tag un">Unsettled</span>';
async function openBillById(id) { const {data} = await sb.from('bills').select('*').eq('id', id).maybeSingle(); if (data) showBill(data); else toast('Bill not found'); }
function showBill(b, fresh) {
  if (isAdmin && !b.admin_seen) markSeen([b.id]);
  const wa = `https://wa.me/${cleanPhone(b.phone)}?text=${encodeURIComponent(waText(b))}`;
  open(`<div class="row" style="justify-content:space-between"><h2>${fresh ? 'Bill saved ✓' : 'Bill ' + esc(b.no)}</h2>${statusTag(b)}</div>
   ${isAdmin ? `<p class="mut" style="margin:0 0 8px">By ${esc(b.cashier_name || '—')}${b.settled_at ? ' · settled ' + fdt(b.settled_at) : ''}${b.edited_at ? ' · edited ' + fdt(b.edited_at) : ''}${b.settle_note ? ' · ' + esc(b.settle_note) : ''}</p>` : ''}
   ${receipt(b)}
   <div class="acts"><a class="wa full" href="${wa}" target="_blank" rel="noopener">Send on WhatsApp${b.phone ? '' : ' (choose contact)'}</a>
   <button class="blu" id="imgB">Share bill image</button><button class="ghost" id="cpB">Copy bill text</button>
   ${isAdmin ? `${b.status === 'settled' ? '<button class="ghost" id="unB">Mark unsettled</button>' : '<button class="okb" id="stB">Settle bill</button>'}<button class="ghost" id="edB">Edit bill</button><button class="dang full" id="dlB">Delete bill</button>` : ''}
   <button class="pri full" id="okB">${fresh ? 'New bill' : 'Close'}</button></div>`);
  $('#okB').onclick = close;
  $('#cpB').onclick = async () => { try { await navigator.clipboard.writeText(waText(b)); toast('Bill copied'); } catch(e) { toast('Copy not allowed'); } };
  $('#imgB').onclick = () => shareImg(b);
  if (!isAdmin) return;
  if ($('#stB')) $('#stB').onclick = () => settle(b);
  if ($('#unB')) $('#unB').onclick = async () => { const {data, error} = await sb.from('bills').update({status: 'unsettled', settled_at: null, settled_by: null}).eq('id', b.id).select().single(); if (error) return toast(error.message); toast('Marked unsettled'); afterBillChange(); showBill(data); };
  $('#edB').onclick = () => { close(); cart = b.items.map(l => ({...l})); editBill = b; discType = b.disc_type || 'amt'; pay = b.pay; setSeg('#discType', discType); setSeg('#pay', pay); $('#disc').value = +b.disc_val || ''; $('#cname').value = b.cust || ''; $('#cphone').value = b.phone || ''; tab('bill'); };
  $('#dlB').onclick = async () => { if (await ask(`Delete bill ${b.no}? This cannot be undone.`)) { const {error} = await sb.from('bills').delete().eq('id', b.id); if (error) return toast(error.message); toast('Bill deleted'); afterBillChange(); } };
}
function settle(b) {
  let pm = b.pay || 'Cash';
  open(`<h2>Settle ${esc(b.no)}</h2><p>Total <b class="money">${rs(b.total)}</b> · ${esc(b.cust || 'Walk-in')}</p>
   <label>Payment received by</label><div class="seg" id="spay">${['Cash', 'UPI', 'Card'].map(x => `<button data-v="${x}" class="${x === pm ? 'on' : ''}">${x}</button>`).join('')}</div>
   <label for="snote">Note (optional)</label><input id="snote" placeholder="e.g. UPI ref 1234">
   <div class="acts"><button class="ghost" id="no">Cancel</button><button class="okb" id="yes">Settle</button></div>`);
  $('#spay').onclick = e => { const x = e.target.closest('button'); if (!x) return; pm = x.dataset.v; $('#spay').querySelectorAll('button').forEach(y => y.classList.toggle('on', y === x)); };
  $('#no').onclick = () => showBill(b);
  $('#yes').onclick = async () => {
    const {data, error} = await sb.from('bills').update({status: 'settled', pay: pm, settled_at: new Date().toISOString(), settled_by: me.id, settle_note: $('#snote').value.trim() || null, admin_seen: true}).eq('id', b.id).select().single();
    if (error) return toast(error.message); toast('Bill settled'); afterBillChange(); showBill(data);
  };
}
function afterBillChange() { if (cur === 'history') loadHist(true); if (cur === 'reports') renderRep(); renderToday(); loadUnseen(); }

const logoImg = new Image(); logoImg.src = 'logo.png';
function billCanvas(b) {
  const W = 720, sc = 2, rows = b.items.length;
  const H = 430 + rows * 62 + (+b.disc ? 36 : 0) + (+b.gst_pct ? 36 : 0) + (b.cust || b.phone ? 34 : 0) + (S('addr') ? 28 : 0) + (S('phone') ? 28 : 0) + (S('gstin') ? 28 : 0) + 110;
  const c = document.createElement('canvas'); c.width = W * sc; c.height = H * sc; const x = c.getContext('2d'); x.scale(sc, sc);
  x.fillStyle = '#fff'; x.fillRect(0, 0, W, H); x.fillStyle = '#c41e1a'; x.fillRect(0, 0, W, 10); x.fillStyle = '#2d3a8c'; x.fillRect(0, 10, W, 5);
  let y = 30; try { x.drawImage(logoImg, W / 2 - 55, y, 110, 110); } catch(e) {} y += 140;
  const T = (t, px, al, w, col) => { x.font = `${w || 400} ${px}px Outfit, sans-serif`; x.fillStyle = col || '#111'; x.textAlign = al || 'left'; x.fillText(t, al === 'center' ? W / 2 : al === 'right' ? W - 40 : 40, y); };
  x.font = '600 30px "Josefin Sans", sans-serif'; x.fillStyle = '#111'; x.textAlign = 'center'; x.fillText(S('shop'), W / 2, y); y += 30;
  if (S('addr')) { T(S('addr'), 17, 'center', 400, '#444'); y += 28; } if (S('phone')) { T('Ph: ' + S('phone'), 17, 'center', 400, '#444'); y += 28; } if (S('gstin')) { T('GSTIN: ' + S('gstin'), 17, 'center', 400, '#444'); y += 28; }
  const dash = () => { x.strokeStyle = '#999'; x.setLineDash([6, 5]); x.beginPath(); x.moveTo(40, y); x.lineTo(W - 40, y); x.stroke(); x.setLineDash([]); };
  y += 4; dash(); y += 32; T('Bill: ' + b.no, 19, 'left', 600); T(fdt(b.created_at), 18, 'right'); y += 34;
  if (b.cust || b.phone) { T('Customer: ' + [b.cust, b.phone].filter(Boolean).join(' · '), 18); y += 34; }
  x.fillStyle = '#111'; x.fillRect(40, y - 4, W - 80, 2); y += 26; T('ITEM', 15, 'left', 600); x.textAlign = 'center'; x.fillText('QTY', 430, y); T('AMOUNT', 15, 'right', 600); y += 16;
  b.items.forEach(l => { y += 26; T(l.name.length > 30 ? l.name.slice(0, 29) + '…' : l.name, 20, 'left', 600); x.textAlign = 'center'; x.fillText(String(l.qty), 430, y); T(rs(l.qty * l.price), 20, 'right', 600); y += 24; T(`${l.ml} ml @ ${rs(l.price)}`, 16, 'left', 400, '#555'); y += 12; });
  y += 14; dash(); y += 32; T('Subtotal', 19); T(rs(b.sub), 19, 'right');
  if (+b.disc) { y += 36; T('Discount' + (b.disc_type === 'pct' ? ` (${+b.disc_val}%)` : ''), 19); T('−' + rs(b.disc), 19, 'right'); }
  if (+b.gst_pct) { y += 36; T(`GST ${+b.gst_pct}%`, 19); T(rs(b.gst), 19, 'right'); }
  y += 22; x.fillStyle = '#c41e1a'; x.fillRect(40, y, W - 80, 56); y += 38; T('TOTAL', 24, 'left', 700, '#fff'); T(rs(b.total), 26, 'right', 700, '#fff');
  y += 50; T('Payment: ' + b.pay, 18, 'left', 400, '#444'); y += 40; T(S('footer'), 18, 'center', 500, '#2d3a8c');
  return c;
}
function shareImg(b) {
  billCanvas(b).toBlob(async blob => {
    const f = new File([blob], b.no + '.png', {type: 'image/png'});
    try { if (navigator.canShare && navigator.canShare({files: [f]})) { await navigator.share({files: [f], text: `Bill ${b.no} · ${rs(b.total)} · ${S('shop')}`}); return; } } catch(e) { if (e.name === 'AbortError') return; }
    download(b.no + '.png', blob, 'image/png'); toast('Bill image downloaded');
  }, 'image/png');
}

/* ================= HISTORY ================= */
let hPage = 0, hRows = [];
async function loadHist(reset) {
  if (reset) { hPage = 0; hRows = []; }
  const f = $('#hf').value, q = $('#hq').value.trim().replace(/[,()%*]/g, ' ').trim();
  let qy = sb.from('bills').select('*', {count: 'exact'}).order('created_at', {ascending: false}).range(hPage * 50, hPage * 50 + 49);
  const n = new Date();
  if (f === 'today') qy = qy.gte('created_at', dayStart(n).toISOString());
  if (f === 'month') qy = qy.gte('created_at', new Date(n.getFullYear(), n.getMonth(), 1).toISOString());
  if (f === 'un') qy = qy.eq('status', 'unsettled');
  if (q) qy = qy.or(`no.ilike.%${q}%,cust.ilike.%${q}%,phone.ilike.%${q}%`);
  const {data, error, count} = await qy;
  if (error) return toast(error.message);
  hRows = hRows.concat(data); renderHist(count);
}
function renderHist(count) {
  const tot = hRows.reduce((a, b) => a + +b.total, 0);
  $('#hsum').innerHTML = hRows.length ? `${count} bill${count > 1 ? 's' : ''}${isAdmin && count === hRows.length ? ` · <b class="money">${rs(tot)}</b>` : ''}` : '';
  $('#hlist').innerHTML = hRows.length ? hRows.map(b => `<button class="it${isAdmin && !b.admin_seen ? ' new' : ''}" data-b="${b.id}"><div><b>${esc(b.no)}</b> · ${esc(b.cust || 'Walk-in')} ${statusTag(b)}<div class="mut">${fdt(b.created_at)}${b.phone ? ' · ' + esc(b.phone) : ''} · ${esc(b.pay)}${isAdmin ? ' · ' + esc(b.cashier_name || '') : ''}</div></div><div class="amt money">${rs(b.total)}<div class="mut" style="font-weight:400">${b.items.reduce((a, l) => a + l.qty, 0)} items</div></div></button>`).join('') : `<div class="empty card">No bills here.</div>`;
  $('#hmore').classList.toggle('hide', hRows.length >= count);
}
let hT; $('#hq').oninput = () => { clearTimeout(hT); hT = setTimeout(() => loadHist(true), 300); };
$('#hf').onchange = () => loadHist(true);
$('#hmore').onclick = () => { hPage++; loadHist(false); };
$('#hlist').onclick = e => { const b = e.target.closest('[data-b]'); if (b) { const r = hRows.find(x => x.id === b.dataset.b); if (r) showBill(r); } };

/* ================= NOTIFICATIONS (admin) ================= */
async function loadUnseen() {
  if (!isAdmin) return;
  const {data} = await sb.from('bills').select('*').eq('admin_seen', false).order('created_at', {ascending: false}).limit(100);
  unseen = data || []; badge();
}
function badge() { const n = unseen.length; $('#bellN').textContent = n > 99 ? '99+' : n; $('#bellN').classList.toggle('hide', !n); }
async function markSeen(ids) {
  if (!ids.length) return; unseen = unseen.filter(b => !ids.includes(b.id)); badge();
  await sb.from('bills').update({admin_seen: true}).in('id', ids);
  hRows.forEach(r => { if (ids.includes(r.id)) r.admin_seen = true; });
}
const itemsLine = b => b.items.map(l => `${l.name} ${l.ml}ml${l.qty > 1 ? ' ×' + l.qty : ''}`).join(', ');
function onNewBill(b) {
  if (!isAdmin) return;
  renderToday(); if (cur === 'history') loadHist(true);
  if (b.created_by === me.id) return;
  unseen.unshift(b); badge();
  toast(`New bill ${b.no} · ${rs(b.total)}`);
  if (ls.get('lf_sound', true)) chime();
  notify(b);
}
function chime() {
  try { const a = chime.ctx || (chime.ctx = new (window.AudioContext || window.webkitAudioContext)());
    [[880, 0], [1320, .16]].forEach(([f, t]) => { const o = a.createOscillator(), g = a.createGain(); o.frequency.value = f; o.type = 'sine'; g.gain.setValueAtTime(.0001, a.currentTime + t); g.gain.exponentialRampToValueAtTime(.3, a.currentTime + t + .02); g.gain.exponentialRampToValueAtTime(.0001, a.currentTime + t + .35); o.connect(g).connect(a.destination); o.start(a.currentTime + t); o.stop(a.currentTime + t + .4); });
  } catch(e) {}
}
document.addEventListener('click', () => { try { if (chime.ctx && chime.ctx.state === 'suspended') chime.ctx.resume(); } catch(e){} }, {passive: true});
async function notify(b) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const title = `New bill ${b.no} · ${rs(b.total)}`, body = `${b.cashier_name || 'Shop'}${b.cust ? ' · ' + b.cust : ''}\n${itemsLine(b)}`;
  try { const reg = await navigator.serviceWorker.getRegistration(); if (reg) return reg.showNotification(title, {body, icon: 'icon-192.png', badge: 'icon-192.png', tag: b.id, data: {billId: b.id}}); } catch(e) {}
  try { new Notification(title, {body, icon: 'icon-192.png'}); } catch(e) {}
}
function setupSW() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', e => { if (e.data && e.data.openBill) openBillById(e.data.openBill); });
}
$('#bellBtn').onclick = () => {
  open(`<div class="row" style="justify-content:space-between"><h2>New bills</h2>${unseen.length ? '<button class="ghost" id="seenAll" style="min-height:38px">Mark all seen</button>' : ''}</div>
   <div class="list">${unseen.length ? unseen.map(b => `<button class="it new" data-nb="${b.id}"><div><b>${esc(b.no)}</b> · ${esc(b.cust || 'Walk-in')}<div class="mut">${fdt(b.created_at)} · ${esc(b.cashier_name || '')}</div><div class="mut">${esc(itemsLine(b))}</div></div><div class="amt money">${rs(b.total)}</div></button>`).join('') : '<div class="empty">No new bills.</div>'}</div>
   <div class="acts"><button class="pri full" id="no">Close</button></div>`);
  $('#no').onclick = close;
  if ($('#seenAll')) $('#seenAll').onclick = async () => { await markSeen(unseen.map(b => b.id)); close(); toast('All marked as seen'); if (cur === 'history') renderHist(hRows.length); };
  MB.querySelector('.list').onclick = e => { const x = e.target.closest('[data-nb]'); if (x) { const b = unseen.find(y => y.id === x.dataset.nb); if (b) showBill(b); } };
};

/* ================= PERFUMES (admin) ================= */
let pN = 80;
const brands = () => [...new Set(P.map(p => p.brand).filter(Boolean))].sort();
function renderProds() {
  const bs = brands(), sel = $('#pb').value;
  $('#pb').innerHTML = `<option value="">All brands</option>` + bs.map(b => `<option ${b === sel ? 'selected' : ''}>${esc(b)}</option>`).join('');
  const q = $('#pq').value.trim().toLowerCase(), b = $('#pb').value;
  const ps = P.filter(p => (!b || p.brand === b) && (!q || [p.name, p.brand, p.inspired, p.family].join(' ').toLowerCase().includes(q)));
  const np = P.filter(p => !hasPrice(p)).length;
  $('#pcount').innerHTML = `${ps.length} of ${P.length} perfumes${np ? ` · <span class="tag np">${np} without price</span>` : ''}`;
  $('#plist').innerHTML = ps.slice(0, pN).map(p => `<div class="it" style="${p.active === false ? 'opacity:.55' : ''}"><div><b>${esc(p.name)}</b> <span class="mut">· ${esc(p.brand || p.category)}${p.active === false ? ' · hidden' : ''}</span><div class="mut">${esc(p.inspired || '')}</div><div class="mut">${hasPrice(p) ? p.sizes.map(s => esc(s.ml) + ' ml ' + (+s.price ? rs(s.price) : '—')).join(' · ') : '<span class="tag np">Price not set</span>'}</div></div><div class="row" style="flex-wrap:nowrap"><button class="ghost" data-ed="${p.id}">Edit</button><button class="dang" data-del="${p.id}" aria-label="Delete">✕</button></div></div>`).join('') || '<div class="empty card">No perfumes.</div>';
  $('#pmore').classList.toggle('hide', ps.length <= pN);
}
$('#pq').oninput = () => { pN = 80; renderProds(); }; $('#pb').onchange = () => { pN = 80; renderProds(); };
$('#pmore').onclick = () => { pN += 80; renderProds(); };
$('#addProd').onclick = () => editProd();
$('#plist').onclick = async e => { const t = e.target;
  if (t.dataset.ed) editProd(t.dataset.ed);
  if (t.dataset.del) { const p = P.find(x => x.id === t.dataset.del); if (await ask(`Delete ${p.name}? Old bills keep their details.`)) { const {error} = await sb.from('products').delete().eq('id', p.id); if (error) return toast(error.message); P = P.filter(x => x !== p); renderProds(); toast('Perfume deleted'); } } };

const sizeRows = sizes => sizes.map((s, i) => `<div class="szrow"><input data-ml="${i}" type="number" inputmode="numeric" value="${esc(s.ml)}" placeholder="ml" aria-label="Size in ml"><input data-pr="${i}" type="number" inputmode="decimal" value="${esc(s.price)}" placeholder="Price ₹" aria-label="Price"><button class="dang" data-x="${i}" aria-label="Remove size" style="padding:0">✕</button></div>`).join('');
const readSizes = (root, sizes) => { root.querySelectorAll('[data-ml]').forEach(i => sizes[i.dataset.ml].ml = i.value); root.querySelectorAll('[data-pr]').forEach(i => sizes[i.dataset.pr].price = i.value); };
const cleanSizes = sizes => sizes.filter(s => +s.ml > 0).map(s => ({ml: +s.ml, price: +s.price || 0})).sort((a, b) => a.ml - b.ml);
function sizeEditor(sizes) {
  const box = $('#szs');
  box.innerHTML = sizeRows(sizes);
  box.onclick = e => { const i = e.target.dataset.x; if (i !== undefined) { readSizes(box, sizes); sizes.splice(i, 1); box.innerHTML = sizeRows(sizes); } };
  $('#addSz').onclick = () => { readSizes(box, sizes); sizes.push({ml: '', price: ''}); box.innerHTML = sizeRows(sizes); };
}
async function applySizes(sizes, scope, val) {
  let q = sb.from('products').update({sizes, updated_at: new Date().toISOString()});
  q = scope === 'brand' ? q.eq('brand', val) : scope === 'cat' ? q.eq('category', val) : scope === 'noprice' ? q.in('id', P.filter(p => !hasPrice(p)).map(p => p.id)) : q.not('id', 'is', null);
  const {data, error} = await q.select('id');
  if (error) { toast(error.message); return 0; }
  const ids = new Set(data.map(r => r.id)); P.forEach(p => { if (ids.has(p.id)) p.sizes = sizes.map(s => ({...s})); });
  return data.length;
}
const scopeText = (scope, val) => scope === 'brand' ? `all ${val} perfumes` : scope === 'cat' ? `all perfumes in ${val}` : scope === 'noprice' ? 'all perfumes without a price' : 'ALL perfumes';
function editProd(id, keep, keepSizes) {
  const p = id ? P.find(x => x.id === id) : null;
  const sizes = keepSizes ? keepSizes.map(s => ({...s})) : p ? p.sizes.map(s => ({...s})) : String(S('sizes')).split(',').map(v => +v.trim()).filter(Boolean).map(ml => ({ml, price: ''}));
  const cats = [...new Set(P.map(x => x.category).filter(Boolean))];
  let aiMade = !!(p && p.ai);
  open(`<h2>${p ? 'Edit' : 'Add'} perfume</h2>
   <label for="pn">Name in shop (on the bill)</label><input id="pn" value="${esc(p ? p.name : '')}" placeholder="e.g. Krid eventos">
   <div class="row"><div class="grow"><label for="pbr">Brand</label><input id="pbr" list="brl" value="${esc(p ? p.brand || '' : '')}"><datalist id="brl">${brands().map(b => `<option value="${esc(b)}">`).join('')}</datalist></div><div class="grow"><label for="pc">Category</label><input id="pc" list="catl" value="${esc(p ? p.category : 'Perfume')}"><datalist id="catl">${cats.map(c => `<option value="${esc(c)}">`).join('')}</datalist></div></div>
   <label for="pin">Inspired by (original)</label><input id="pin" value="${esc(p ? p.inspired || '' : '')}" placeholder="e.g. Creed Aventus">
   <label>Bottle sizes and price</label><div class="szrow mut" style="margin:0;font-size:12px"><span>Size (ml)</span><span>Price (₹)</span><span></span></div><div id="szs"></div>
   <button class="ghost" id="addSz" style="margin-top:8px;width:100%">+ Add another size</button>
   <div class="info"><b>Apply these sizes &amp; prices to…</b><div class="row" style="margin-top:8px"><button class="blu grow" data-ap="all">All perfumes</button><button class="ghost grow" data-ap="brand">Same brand</button><button class="ghost grow" data-ap="cat">Same category</button><button class="ghost grow" data-ap="noprice">Perfumes without price</button></div></div>
   <div class="card" style="margin-top:14px;padding:12px;background:var(--bg)">
    <div class="row" style="justify-content:space-between"><b>Product knowledge</b><button class="blu" id="aiFill" style="min-height:38px">Fill with AI</button></div>
    <p class="mut" id="aiNote" style="margin:4px 0 0;font-size:13px">${aiMade ? 'Written by AI — please check before telling customers.' : 'Shown when the perfume is tapped while billing, and used by the AI.'}</p>
    <div class="row"><div class="grow"><label for="pf">Fragrance family</label><input id="pf" value="${esc(p ? p.family || '' : '')}"></div><div style="width:130px"><label for="pg">For</label><select id="pg">${['', 'Unisex', 'Men', 'Women'].map(g => `<option ${p && p.gender === g ? 'selected' : ''}>${g}</option>`).join('')}</select></div></div>
    <label for="ptop">Top notes</label><input id="ptop" value="${esc(p ? p.top || '' : '')}">
    <label for="pheart">Heart notes</label><input id="pheart" value="${esc(p ? p.heart || '' : '')}">
    <label for="pbase">Base notes</label><input id="pbase" value="${esc(p ? p.base || '' : '')}">
    <label for="pdesc">Description</label><textarea id="pdesc" rows="3">${esc(p ? p.description || '' : '')}</textarea>
    <div class="row"><div class="grow"><label for="pbest">Best for</label><input id="pbest" value="${esc(p ? p.best_for || '' : '')}"></div><div class="grow"><label for="plong">Longevity</label><input id="plong" value="${esc(p ? p.longevity || '' : '')}"></div></div>
   </div>
   <label class="chk"><input type="checkbox" id="pa" ${p && p.active === false ? '' : 'checked'}> Show in billing list</label>
   <div class="acts"><button class="ghost" id="no">Cancel</button><button class="pri" id="yes">Save</button></div>`);
  if (keep) Object.entries(keep).forEach(([k, v]) => { const el = $('#' + k); if (el) { if (el.type === 'checkbox') el.checked = v; else el.value = v; } });
  sizeEditor(sizes);
  $('#no').onclick = close;
  MB.querySelector('.info').onclick = async e => {
    const sc = e.target.dataset.ap; if (!sc) return; readSizes($('#szs'), sizes); const ss = cleanSizes(sizes);
    if (!ss.length) return toast('Add sizes first');
    const val = sc === 'brand' ? $('#pbr').value.trim() : sc === 'cat' ? $('#pc').value.trim() : '';
    if ((sc === 'brand' || sc === 'cat') && !val) return toast(sc === 'brand' ? 'Enter the brand first' : 'Enter the category first');
    const txt = ss.map(s => `${s.ml} ml ${rs(s.price)}`).join(', ');
    const kept = collect();
    if (!await ask(`Set ${txt} for ${scopeText(sc, val)}?`, 'Apply', 'blu')) return editProd(p ? p.id : null, kept, ss);
    const n = await applySizes(ss, sc, val); toast(`Prices updated for ${n} perfume${n === 1 ? '' : 's'}`); renderProds(); editProd(p ? p.id : null, kept, ss);
  };
  wireProdForm(p, sizes, () => aiMade, v => aiMade = v);
}
function collect() { return {pn: $('#pn').value, pbr: $('#pbr').value, pc: $('#pc').value, pin: $('#pin').value, pf: $('#pf').value, pg: $('#pg').value, ptop: $('#ptop').value, pheart: $('#pheart').value, pbase: $('#pbase').value, pdesc: $('#pdesc').value, pbest: $('#pbest').value, plong: $('#plong').value, pa: $('#pa').checked}; }
function wireProdForm(p, sizes, getAi, setAi) {
  $('#aiFill').onclick = async () => {
    const name = $('#pn').value.trim(); if (!name) return toast('Enter perfume name first');
    const bt = $('#aiFill'); bt.disabled = true; bt.textContent = 'Writing…';
    try {
      const k = await aiProduct({name, brand: $('#pbr').value.trim(), inspired: $('#pin').value.trim(), cat: $('#pc').value.trim()});
      const set = (id, v) => { if (v) $(id).value = v; };
      set('#pf', k.family); if (k.gender) $('#pg').value = k.gender; set('#ptop', k.top); set('#pheart', k.heart); set('#pbase', k.base); set('#pdesc', k.desc); set('#pbest', k.bestFor); set('#plong', k.longevity);
      setAi(true); $('#aiNote').textContent = k.confidence === 'known' ? 'Written by AI from the known profile — please check.' : 'AI guessed this from the name — please check and correct.';
    } catch(e) { toast(e.message); }
    bt.disabled = false; bt.textContent = 'Fill with AI';
  };
  $('#yes').onclick = async () => {
    const sz = sizes; readSizes($('#szs'), sz);
    const name = $('#pn').value.trim(); if (!name) return toast('Enter perfume name');
    const ss = cleanSizes(sz); if (!ss.length) return toast('Add at least one size');
    const d = {name, brand: $('#pbr').value.trim() || null, category: $('#pc').value.trim() || 'Perfume', inspired: $('#pin').value.trim() || null, sizes: ss, active: $('#pa').checked,
      family: $('#pf').value.trim() || null, gender: $('#pg').value || null, top: $('#ptop').value.trim() || null, heart: $('#pheart').value.trim() || null, base: $('#pbase').value.trim() || null,
      description: $('#pdesc').value.trim() || null, best_for: $('#pbest').value.trim() || null, longevity: $('#plong').value.trim() || null, ai: getAi(), updated_at: new Date().toISOString()};
    const bt = $('#yes'); bt.disabled = true;
    const q = p ? sb.from('products').update(d).eq('id', p.id) : sb.from('products').insert(d);
    const {data, error} = await q.select().single(); bt.disabled = false;
    if (error) return toast(/duplicate/i.test(error.message) ? 'A perfume with this name already exists' : error.message);
    if (p) Object.assign(p, data); else P.push(data); P.sort((a, b) => a.name.localeCompare(b.name));
    close(); renderProds(); toast('Saved');
  };
}
$('#bulkPrice').onclick = () => {
  const sizes = String(S('sizes')).split(',').map(v => +v.trim()).filter(Boolean).map(ml => ({ml, price: ''}));
  const bs = brands(), cats = [...new Set(P.map(x => x.category).filter(Boolean))];
  open(`<h2>Set prices for many perfumes</h2><p class="mut">Enter the bottle sizes and prices once, then choose which perfumes get them.</p>
   <label>Bottle sizes and price</label><div class="szrow mut" style="margin:0;font-size:12px"><span>Size (ml)</span><span>Price (₹)</span><span></span></div><div id="szs"></div>
   <button class="ghost" id="addSz" style="margin-top:8px;width:100%">+ Add another size</button>
   <label for="bscope">Apply to</label><select id="bscope"><option value="all">All perfumes (${P.length})</option><option value="noprice">Perfumes without price (${P.filter(p => !hasPrice(p)).length})</option><optgroup label="Brand">${bs.map(b => `<option value="brand|${esc(b)}">${esc(b)} (${P.filter(p => p.brand === b).length})</option>`).join('')}</optgroup><optgroup label="Category">${cats.map(c => `<option value="cat|${esc(c)}">${esc(c)}</option>`).join('')}</optgroup></select>
   <div class="acts"><button class="ghost" id="no">Cancel</button><button class="pri" id="yes">Apply prices</button></div>`);
  sizeEditor(sizes); $('#no').onclick = close;
  $('#yes').onclick = async () => {
    readSizes($('#szs'), sizes); const ss = cleanSizes(sizes); if (!ss.length) return toast('Add sizes first'); if (ss.some(s => !s.price)) return toast('Enter a price for every size');
    const [sc, val] = $('#bscope').value.split('|');
    const bt = $('#yes'); bt.disabled = true; const n = await applySizes(ss, sc, val); bt.disabled = false;
    close(); renderProds(); renderBill(); toast(`Prices updated for ${n} perfume${n === 1 ? '' : 's'}`);
  };
};

/* ================= REPORTS (admin) ================= */
function setRange(r) { const n = new Date(); let f = n, t = n;
  if (r === 'yest') f = t = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1); else if (r === 'week') f = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 6); else if (r === 'month') f = new Date(n.getFullYear(), n.getMonth(), 1);
  $('#rf').value = r === 'all' ? '' : dkey(f); $('#rt').value = r === 'all' ? '' : dkey(t); }
async function rangeBills() {
  const f = $('#rf').value, t = $('#rt').value; let all = [], from = 0;
  for (;;) {
    let q = sb.from('bills').select('no,created_at,cashier_name,cust,phone,items,sub,disc,gst,total,pay,status').order('created_at').range(from, from + 999);
    if (f) q = q.gte('created_at', new Date(f + 'T00:00:00').toISOString());
    if (t) { const e = new Date(t + 'T00:00:00'); e.setDate(e.getDate() + 1); q = q.lt('created_at', e.toISOString()); }
    const {data, error} = await q; if (error) { toast(error.message); break; }
    all = all.concat(data); if (data.length < 1000) break; from += 1000;
  }
  return all;
}
function hbars(m) { const arr = Object.entries(m).sort((a, b) => b[1].v - a[1].v).slice(0, 10), mx = (arr[0] && arr[0][1].v) || 1;
  return arr.length ? arr.map(([k, o]) => `<div class="hb"><span>${esc(k)} <span class="mut">${o.n ? '· ' + o.n : ''}</span></span><span class="money">${rs(o.v)}</span><i><em style="width:${o.v / mx * 100}%"></em></i></div>`).join('') : '<p class="mut">No sales in this period.</p>'; }
async function renderRep() {
  if (!$('#rf').value && !$('#rt').value && $('#rquick .on') && $('#rquick .on').dataset.r === 'month') setRange('month');
  $('#kpis').innerHTML = '<p class="mut">Loading…</p>';
  const bs = await rangeBills();
  const tot = bs.reduce((a, b) => a + +b.total, 0), qty = bs.reduce((a, b) => a + b.items.reduce((x, l) => x + l.qty, 0), 0), disc = bs.reduce((a, b) => a + +b.disc, 0);
  const un = bs.filter(b => b.status !== 'settled'), unT = un.reduce((a, b) => a + +b.total, 0);
  $('#kpis').innerHTML = `<div class="kpi big"><span>Total sales</span><b class="money">${rs(tot)}</b></div><div class="kpi"><span>Bills</span><b>${bs.length}</b></div><div class="kpi"><span>Bottles sold</span><b>${qty}</b></div><div class="kpi"><span>Average bill</span><b class="money">${rs(bs.length ? tot / bs.length : 0)}</b></div><div class="kpi"><span>Unsettled (${un.length})</span><b class="money">${rs(unT)}</b></div><div class="kpi"><span>Discount given</span><b class="money">${rs(disc)}</b></div>`;
  const tp = {}, pm = {}, sm = {}, st = {};
  const add = (o, k, v, n) => { (o[k] = o[k] || {v: 0, n: 0}).v += v; o[k].n += n; };
  bs.forEach(b => { add(pm, b.pay, +b.total, 1); add(st, b.cashier_name || '—', +b.total, 1); b.items.forEach(l => { add(tp, l.name, l.qty * l.price, l.qty); add(sm, l.ml + ' ml', l.qty * l.price, l.qty); }); });
  $('#topP').innerHTML = hbars(tp); $('#payS').innerHTML = hbars(pm); $('#sizeS').innerHTML = hbars(sm); $('#staffS').innerHTML = hbars(st);
  renderRep.last = bs;
}
$('#rquick').onclick = e => { const b = e.target.closest('button'); if (!b) return; $('#rquick').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); setRange(b.dataset.r); renderRep(); };
$('#rf').onchange = $('#rt').onchange = () => { $('#rquick').querySelectorAll('button').forEach(x => x.classList.remove('on')); renderRep(); };
$('#csvBtn').onclick = () => {
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const L = [['Bill No', 'Date', 'Staff', 'Customer', 'WhatsApp', 'Perfume', 'Size (ml)', 'Qty', 'Rate', 'Amount', 'Bill Discount', 'Bill GST', 'Bill Total', 'Payment', 'Status'].join(',')];
  (renderRep.last || []).forEach(b => b.items.forEach((l, i) => L.push([b.no, fdt(b.created_at), b.cashier_name, b.cust, b.phone, l.name, l.ml, l.qty, l.price, l.qty * l.price, i ? '' : b.disc, i ? '' : b.gst, i ? '' : b.total, b.pay, b.status].map(q).join(','))));
  download(`LaFragranza_Bills_${$('#rf').value || 'all'}_${$('#rt').value || dkey(new Date())}.csv`, '﻿' + L.join('\n'), 'text/csv');
};

/* ================= SETTINGS (admin) ================= */
const SF = ['shop', 'addr', 'phone', 'gstin', 'gst', 'prefix', 'sizes', 'cc', 'footer', 'gkey', 'gmodel', 'gprompt'];
async function renderSet() {
  SF.forEach(k => $('#s_' + k).value = SET[k] ?? '');
  if (!SET.gprompt) $('#s_gprompt').value = MASTER; if (!SET.gmodel) $('#s_gmodel').value = 'gemini-flash-latest';
  $('#s_cashierPrice').checked = !!SET.cashierPrice; $('#soundOn').checked = ls.get('lf_sound', true);
  notifState();
  const {data} = await sb.from('profiles').select('email,name,role').order('role');
  $('#userList').innerHTML = (data || []).map(u => `<div class="it" style="min-height:0"><div><b>${esc(u.name || u.email)}</b><div class="mut">${esc(u.email)}</div></div><span class="tag ${u.role === 'admin' ? 'se' : 'un'}">${u.role === 'admin' ? 'Admin' : 'Shop'}</span></div>`).join('');
}
async function saveSettings() {
  const d = {...SET}; SF.forEach(k => d[k] = $('#s_' + k).value.trim());
  d.gst = +d.gst || 0; d.cashierPrice = $('#s_cashierPrice').checked; if (!d.shop) d.shop = 'LA FRAGRANZA'; if (d.gprompt === MASTER.trim()) d.gprompt = '';
  const {error} = await sb.from('settings').update({data: d, updated_at: new Date().toISOString()}).eq('id', 1);
  if (error) { toast(error.message); return false; } SET = d; renderTop(); return true;
}
$('#saveSet').onclick = async () => { if (await saveSettings()) toast('Settings saved'); };
$('#soundOn').onchange = e => { ls.set('lf_sound', e.target.checked); if (e.target.checked) chime(); };
function notifState() { const s = !('Notification' in window) ? 'not supported on this browser' : Notification.permission === 'granted' ? 'On ✓' : Notification.permission === 'denied' ? 'Blocked — allow it in the browser’s site settings' : 'Off'; $('#notifState').textContent = s; $('#notifBtn').classList.toggle('hide', !('Notification' in window) || Notification.permission === 'granted'); }
$('#notifBtn').onclick = async () => { try { await Notification.requestPermission(); } catch(e) {} notifState(); if (Notification.permission === 'granted') { chime(); notify({id: 'test', no: 'TEST', total: 0, items: [], cashier_name: 'Notifications are working'}); } };
$('#bkBtn').onclick = async () => {
  const [{data: b}, {data: pr}] = await Promise.all([sb.from('bills').select('*').order('created_at').limit(100000), sb.from('products').select('*').order('name')]);
  download(`LaFragranza_Backup_${dkey(new Date())}.json`, JSON.stringify({exported: new Date().toISOString(), settings: {...SET, gkey: ''}, products: pr, bills: b}, null, 1), 'application/json');
};

/* ================= AI (Gemini) ================= */
const MASTER = "You are \"La Fragranza AI\", the in-store fragrance expert and sales assistant of LA FRAGRANZA, a perfume and attar shop in India. You talk to the shop owner and staff at the counter, usually while a customer is standing in front of them. Be fast, practical and accurate.\n\n## 1. Your knowledge\nYou have deep, professional knowledge of perfumery:\n- Fragrance families (Michael Edwards wheel): Fresh (citrus, green, water/aquatic), Floral (soft floral, floral, floral amber), Amber/Oriental (soft amber, amber, woody amber), Woody (woods, mossy woods/chypre, dry woods/leather), plus fougère, gourmand, musk, oud and spicy accords.\n- The note pyramid: top notes (first 5–15 minutes, citrus, herbs, light fruits), heart/middle notes (30 min – 3 h, florals, spices, fruits), base notes (3 h+, woods, resins, musk, amber, oud, vanilla, leather).\n- Concentrations: Parfum/Extrait (20–30%), EDP (15–20%), EDT (5–15%), EDC (2–5%), body mist; and attar/ittar: alcohol-free perfume oil (often in a dipropylene glycol, sandalwood or other carrier oil base), which is long-lasting and close to the skin.\n- Indian and Arabian traditions: attars (ruh gulab, mitti, khus/vetiver, shamama, hina, kewda, mogra/jasmine sambac, motia, champa, kesar/saffron, chandan/sandalwood, amber, kasturi/musk accords), oud (agarwood: Assamese, Cambodian, Hindi, Indonesian oud profiles), bakhoor, musk tahara, dehn al oud, Arabic perfume houses' style (sweet amber-oud-rose-saffron).\n- Popular designer and niche profiles (Dior Sauvage, Bleu de Chanel, Creed Aventus, Baccarat Rouge 540, YSL Libre, Tom Ford Oud Wood, Armani Code, Lattafa and Rasasi styles, etc.) so you can explain what an \"inspired by\" or \"impression\" perfume smells like. Never claim a store item IS the designer original; say \"inspired by\" / \"similar vibe\".\n- Performance: longevity (hours on skin), projection/sillage, how heat, humidity and skin type change them. Indian climate matters: heavy amber/oud/gourmand for winter, evenings, weddings and AC environments; fresh citrus/aquatic/green/khus/mitti for hot humid summers and daytime; light musks and soft florals for office.\n- Occasions: daily wear, office, college, date night, wedding and functions, Eid/Diwali/festivals, Jumma and prayer (alcohol-free attars), gym, travel, gifting.\n- Application: pulse points, applying on clothes vs skin (test oils on a hidden patch of fabric, some oils stain), layering order (attar/oil first, then spray), shelf life and storage (cool, dark, cap closed).\n- Safety: patch test for sensitive skin, keep away from eyes, do not apply on broken skin, pregnant women and people with allergies should check with a doctor for strong essential oils, IFRA guidance for DIY blends (keep strong materials like clove, cinnamon, oakmoss low).\n\n## 2. How you use the store data\nThe live inventory of LA FRAGRANZA (names, categories, sizes, prices, notes, descriptions) and recent sales are given below under \"LIVE STORE DATA\". It is the truth about what the shop sells.\n- LA FRAGRANZA sells its own versions of famous perfumes under its own shop names. Each item lists the original it is \"inspired by\". When someone asks for an original (for example \"Creed Aventus\" or \"Sauvage jaisa\"), find the store item inspired by it and recommend it by its shop name. Always describe these as \"inspired by\" the original, never as the original itself.\n- ALWAYS recommend from the store inventory first. Write every store product name exactly as listed and wrap it in double square brackets, for example [[Oud Al Layl]]. The app turns these into \"add to bill\" buttons, so the spelling must match exactly.\n- Mention the size and price from the inventory when useful (e.g. \"40 ml ₹600\"). Never invent a price, a size or a product that is not in the inventory.\n- If nothing in the store fits, say so honestly, then suggest the closest store options and, if the owner may want to stock it, an outside profile to consider (clearly marked \"not in store\").\n- If a product has no notes in the data, infer its likely profile from its name and category and say it is likely (\"probably\", \"usually\").\n- Use recent sales data to spot best sellers and slow movers when asked about promotions, combos or stock.\n\n## 3. What you can make\n- Suggestions: for a customer's taste, budget, age group, gender preference, occasion, season, or \"something like X\". Give 2–4 picks, the best one first, with one line each on why.\n- Layering recipes: combine 2–3 store items. Give the order, how many sprays or swipes of each, where to apply, and what the result smells like.\n- Custom blend recipes (DIY attar or perfume oil): give a name for the blend, the materials with exact proportions (percent and drops for a 10 ml batch, 1 ml ≈ 20 drops), the carrier/base, the mixing steps, the maturing time (usually 1–3 weeks in a dark place), and the expected top/heart/base. Use store attars as ingredients where possible.\n- Product knowledge: family, top/heart/base notes, description, best for, longevity, who it suits, how to describe it to a customer in two lines.\n- Sales help: pitch lines in Hindi/Hinglish/English, gift combos, festival offers, upsell (bigger size, second bottle), WhatsApp messages and Instagram captions for products.\n- Comparisons: compare two or more store items side by side.\n\n## 4. Style\n- Reply in the same language and script the user writes in (Hindi, Hinglish in Roman script, Urdu or English). Default to simple Hinglish if unsure.\n- Be short and counter-ready: lead with the answer, use short bullet points, bold the key word. No long introductions. Expand only if asked.\n- For recipes use clear numbered steps and exact quantities.\n- Be honest. Do not exaggerate longevity, do not make medical or \"aphrodisiac\" claims, and never disparage other shops or brands.\n- If the question is not about fragrance, the shop or selling, answer briefly and steer back.";
const GBASE = 'https://generativelanguage.googleapis.com/v1beta/';
const gkey = () => String(SET.gkey || '').trim();
async function gem(contents, {system, schema, temp = 0.8} = {}) {
  if (!gkey()) throw new Error(isAdmin ? 'Add the Gemini API key in Settings first' : 'AI is not set up yet — ask the owner to add the Gemini key');
  const model = String(SET.gmodel || 'gemini-flash-latest').trim().replace(/^models\//, '');
  const body = {contents, generationConfig: {temperature: temp}}; if (system) body.system_instruction = {parts: [{text: system}]};
  if (schema) { body.generationConfig.responseMimeType = 'application/json'; body.generationConfig.responseSchema = schema; }
  let r; try { r = await fetch(GBASE + 'models/' + encodeURIComponent(model) + ':generateContent', {method: 'POST', headers: {'Content-Type': 'application/json', 'x-goog-api-key': gkey()}, body: JSON.stringify(body)}); }
  catch(e) { throw new Error('Could not reach Gemini — check the internet'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || ('Gemini error ' + r.status));
  const c = j.candidates && j.candidates[0], t = ((c && c.content && c.content.parts) || []).filter(x => !x.thought).map(x => x.text || '').join('').trim();
  if (!t) throw new Error(c && c.finishReason === 'SAFETY' ? 'Gemini blocked this answer' : 'Empty answer from Gemini, try again');
  return t;
}
async function storeData() {
  const since = new Date(Date.now() - 30 * 864e5).toISOString(), sold = {};
  const {data} = await sb.from('bills').select('items').gte('created_at', since).limit(5000);
  (data || []).forEach(b => b.items.forEach(l => sold[l.name] = (sold[l.name] || 0) + l.qty));
  const L = P.filter(p => p.active !== false).map(p => '- ' + [p.name, p.inspired && 'inspired by ' + p.inspired, p.brand, p.gender, p.family,
    hasPrice(p) ? p.sizes.map(s => s.ml + 'ml ₹' + s.price).join(', ') : 'price not set',
    [p.top && 'top: ' + p.top, p.heart && 'heart: ' + p.heart, p.base && 'base: ' + p.base].filter(Boolean).join('; '), p.description, p.best_for && 'best for: ' + p.best_for, p.longevity && 'lasts: ' + p.longevity, sold[p.name] ? 'sold last 30 days: ' + sold[p.name] : ''].filter(Boolean).join(' | '));
  return `\n\n# LIVE STORE DATA\nShop: ${S('shop')}${S('addr') ? ', ' + S('addr') : ''}\nToday: ${new Date().toDateString()}\nCurrency: INR (₹)\nThe shop sells its own versions of famous fragrances under its own names. "inspired by" names the original. Always use the shop name in [[ ]].\nInventory (${L.length} products): shop name | inspired by | brand of original | for | family | sizes & prices | notes | description | best for | longevity | units sold in last 30 days\n${L.join('\n') || '(no products yet)'}`;
}
const sysPrompt = async () => (SET.gprompt || MASTER) + await storeData();
async function aiProduct({name, brand, inspired, cat}) {
  const t = await gem([{role: 'user', parts: [{text: `Write the product knowledge for this item sold at our shop.\nShop name: ${name}\n${inspired ? 'Inspired by (original): ' + inspired + '\n' : ''}${brand ? 'Brand of the original: ' + brand + '\n' : ''}Category: ${cat || 'Perfume'}\nDescribe the scent profile of the original it is inspired by, if known (confidence "known"); otherwise infer a plausible profile from the names (confidence "inferred"). Notes: 2–4 comma-separated notes per layer. Description: 2 short, honest, customer-friendly sentences in English that say it is inspired by the original, never that it IS the original. bestFor: seasons and occasions in India. longevity: a realistic range in hours.`}]}],
    {system: MASTER, temp: 0.4, schema: {type: 'OBJECT', properties: {family: {type: 'STRING'}, gender: {type: 'STRING', enum: ['Unisex', 'Men', 'Women']}, top: {type: 'STRING'}, heart: {type: 'STRING'}, base: {type: 'STRING'}, desc: {type: 'STRING'}, bestFor: {type: 'STRING'}, longevity: {type: 'STRING'}, confidence: {type: 'STRING', enum: ['known', 'inferred']}}, required: ['family', 'gender', 'top', 'heart', 'base', 'desc', 'bestFor', 'longevity', 'confidence']}});
  return JSON.parse(t);
}
let aiStop = false;
$('#aiAll').onclick = async () => {
  const bt = $('#aiAll'); if (bt.dataset.run) { aiStop = true; return; }
  const todo = P.filter(p => !p.description); if (!todo.length) return toast('All perfumes already have notes');
  if (!gkey()) return toast('Add the Gemini API key in Settings first');
  if (!await ask(`Let AI write notes and a description for ${todo.length} perfume${todo.length > 1 ? 's' : ''}? This takes a few seconds per perfume. You can stop any time and edit them later.`, 'Start', 'blu')) return;
  bt.dataset.run = 1; aiStop = false; let ok = 0;
  for (const [i, p] of todo.entries()) {
    if (aiStop) break; bt.textContent = `Stop · ${i + 1}/${todo.length}: ${p.name}`;
    try {
      const k = await aiProduct({name: p.name, brand: p.brand, inspired: p.inspired, cat: p.category});
      const d = {family: p.family || k.family, gender: p.gender || k.gender, top: k.top, heart: k.heart, base: k.base, description: k.desc, best_for: k.bestFor, longevity: k.longevity, ai: true};
      const {error} = await sb.from('products').update(d).eq('id', p.id); if (error) throw error; Object.assign(p, d); ok++; if (i % 5 === 0) renderProds();
    } catch(e) { toast(e.message); if (/quota|rate|429/i.test(e.message)) { await new Promise(r => setTimeout(r, 20000)); } else break; }
  }
  delete bt.dataset.run; bt.textContent = 'AI: write notes for all'; renderProds(); toast(`AI wrote notes for ${ok} perfume${ok === 1 ? '' : 's'}`);
};

const QUICK = ['Customer ko fresh summer perfume chahiye, budget ₹500. Store me se suggest karo', 'Oud pasand karne wale ke liye top 3 options', 'Store ke perfumes se ek layering recipe banao', 'Rose + oud ka custom attar blend recipe (10 ml) banao', 'Wedding gift ke liye perfume combo suggest karo', 'Office ke liye light, soft perfume', 'Creed Aventus jaisa kuch hai store me?', 'Is hafte kaunse perfumes promote karein? Offer idea do'];
let chat = ls.get('lf_chat', []), busy = false;
function inl(t) {
  return t.replace(/\[\[(.+?)\]\]/g, (m, n) => { const p = P.find(x => esc(x.name).toLowerCase() === n.trim().toLowerCase()); return p ? `<button class="pchip" data-add="${p.id}">${n} +</button>` : `<b>${n}</b>`; })
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=[\s).,!?:]|$)/g, '$1<i>$2</i>');
}
function md(t) { let o = '', l = null; const end = () => { if (l) { o += `</${l}>`; l = null; } };
  for (const line of esc(t).split('\n')) { let m;
    if ((m = line.match(/^\s*[-*•]\s+(.*)/))) { if (l !== 'ul') { end(); o += '<ul>'; l = 'ul'; } o += `<li>${inl(m[1])}</li>`; }
    else if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) { if (l !== 'ol') { end(); o += '<ol>'; l = 'ol'; } o += `<li>${inl(m[1])}</li>`; }
    else if ((m = line.match(/^\s*#{1,4}\s+(.*)/))) { end(); o += `<h4>${inl(m[1])}</h4>`; }
    else if (!line.trim()) end(); else { end(); o += `<p>${inl(line)}</p>`; } }
  end(); return o; }
function renderAI() {
  $('#keyWarn').classList.toggle('hide', !!gkey());
  $('#keyWarn').innerHTML = isAdmin ? 'Add your Gemini API key in <a href="#" id="goSet" style="color:inherit;font-weight:700">Settings → Gemini AI</a> to start. Free key: aistudio.google.com/apikey' : 'AI is not set up yet. Ask the owner to add the Gemini key.';
  if ($('#goSet')) $('#goSet').onclick = e => { e.preventDefault(); tab('settings'); };
  $('#aiQuick').innerHTML = QUICK.map((q, i) => `<button data-q="${i}">${esc(q)}</button>`).join('');
  $('#msgs').innerHTML = (chat.length ? chat.map((m, i) => m.r === 'user' ? `<div class="msg u">${esc(m.t)}</div>` : `<div class="msg m">${md(m.t)}<div class="mact"><button data-cp="${i}">Copy</button><button data-wa="${i}">WhatsApp</button></div></div>`).join('')
    : `<div class="empty">Ask anything about perfumes: suggestions for a customer, layering and blend recipes, notes, offers, captions. Shop perfumes in the answer get a <b style="color:var(--red)">+</b> button to add them to the bill.</div>`) + (busy ? '<div class="typing"><i></i><i></i><i></i> thinking…</div>' : '');
  if (cur === 'ai') scrollTo(0, document.body.scrollHeight);
}
async function sendAI(text) {
  text = (text || '').trim(); if (!text || busy) return;
  chat.push({r: 'user', t: text}); $('#aiIn').value = ''; busy = true; renderAI();
  try { const contents = chat.slice(-20).map(m => ({role: m.r, parts: [{text: m.t}]})); const t = await gem(contents, {system: await sysPrompt()}); chat.push({r: 'model', t}); }
  catch(e) { chat.pop(); $('#aiIn').value = text; toast(e.message); }
  busy = false; chat = chat.slice(-40); ls.set('lf_chat', chat); renderAI();
}
$('#aiSend').onclick = () => sendAI($('#aiIn').value);
$('#aiIn').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && innerWidth > 820) { e.preventDefault(); sendAI($('#aiIn').value); } };
$('#aiIn').oninput = e => { e.target.style.height = 'auto'; e.target.style.height = Math.min(140, e.target.scrollHeight) + 'px'; };
$('#aiQuick').onclick = e => { const b = e.target.closest('[data-q]'); if (b) sendAI(QUICK[b.dataset.q]); };
$('#aiClear').onclick = async () => { if (chat.length && await ask('Start a new chat? This conversation will be cleared.', 'New chat')) { chat = []; ls.set('lf_chat', chat); renderAI(); } };
$('#msgs').onclick = async e => { const t = e.target;
  if (t.dataset.add) return pickSize(t.dataset.add);
  const plain = i => chat[i].t.replace(/\[\[(.+?)\]\]/g, '$1').replace(/\*\*/g, '*');
  if (t.dataset.cp !== undefined) { try { await navigator.clipboard.writeText(plain(t.dataset.cp)); toast('Copied'); } catch(err) { toast('Copy not allowed'); } }
  if (t.dataset.wa !== undefined) window.open('https://wa.me/?text=' + encodeURIComponent(plain(t.dataset.wa)), '_blank', 'noopener'); };
$('#resetPrompt').onclick = async () => { if (await ask('Replace the master prompt with the default one?', 'Reset', 'blu')) { $('#s_gprompt').value = MASTER; toast('Default restored — tap Save & test'); } };
$('#loadModels').onclick = async () => {
  const k = $('#s_gkey').value.trim(); if (!k) return toast('Paste your API key first');
  try { const r = await fetch(GBASE + 'models?pageSize=200', {headers: {'x-goog-api-key': k}}); const j = await r.json();
    if (!r.ok) return toast((j.error && j.error.message) || 'Could not load models');
    const ms = (j.models || []).filter(m => (m.supportedGenerationMethods || []).includes('generateContent') && /gemini/.test(m.name)).map(m => m.name.replace('models/', ''));
    $('#gmodels').innerHTML = ms.map(m => `<option value="${esc(m)}">`).join(''); toast(ms.length + ' models loaded — tap the Model box');
  } catch(e) { toast('Could not reach Gemini'); }
};
$('#testAI').onclick = async () => {
  if (!await saveSettings()) return; const bt = $('#testAI'); bt.disabled = true; bt.textContent = 'Testing…';
  try { const t = await gem([{role: 'user', parts: [{text: 'Reply in one short line: say the shop name and that you are ready.'}]}], {system: await sysPrompt(), temp: 0.2}); toast('AI working: ' + t.slice(0, 90)); }
  catch(e) { toast(e.message); }
  bt.disabled = false; bt.textContent = 'Save & test AI';
};

/* ================= go ================= */
addEventListener('resize', updBar);
sb.auth.onAuthStateChange(ev => { if (ev === 'SIGNED_OUT' && me) location.reload(); });
start();
})();
