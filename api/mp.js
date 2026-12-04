// Reads ger's own MercadoPago movements (outgoing money) with the account's access token.
// The token lives only in the Vercel env var MP_ACCESS_TOKEN; it never reaches the browser.
// Uses the "released money" report: it's generated asynchronously, so a call either returns
// the movements of a recent report or asks MP for a new one and answers {pendiente:true}.

const TOKEN = process.env.MP_ACCESS_TOKEN;
const API = 'https://api.mercadopago.com';
const R = API + '/v1/account/release_report';
const DESDE = '2026-12-02T00:00:00Z';
const FRESH_MS = 3 * 3600e3;
const COLS = ['DATE', 'SOURCE_ID', 'EXTERNAL_REFERENCE', 'RECORD_TYPE', 'DESCRIPTION', 'NET_CREDIT_AMOUNT', 'NET_DEBIT_AMOUNT', 'GROSS_AMOUNT', 'PAYMENT_METHOD'];
const ES = { payout: 'Transferencia', withdrawal: 'Retiro', payment: 'Pago', refund: 'Devolución', chargeback: 'Contracargo' };

const call = (url, opt = {}) => fetch(url, {
  ...opt,
  headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json', ...(opt.headers || {}) },
});

function parseCsv(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) return [];
  const sep = (lines[0].match(/;/g) || []).length > (lines[0].match(/,/g) || []).length ? ';' : ',';
  const split = l => {
    const out = []; let cur = '', q = false;
    for (const ch of l) {
      if (ch === '"') q = !q;
      else if (ch === sep && !q) { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur); return out.map(s => s.trim());
  };
  const H = split(lines[0]).map(h => h.toUpperCase());
  return lines.slice(1).map(l => { const v = split(l), o = {}; H.forEach((h, i) => { o[h] = v[i]; }); return o; });
}

const num = v => { const n = Number(String(v || '').replace(',', '.')); return isFinite(n) ? n : 0; };
const when = x => Date.parse(x.date_created || x.generation_date || x.last_modified || x.end_date || 0) || 0;

async function name(id) {
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 3000);
    const r = await call(API + '/v1/payments/' + encodeURIComponent(id), { signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return '';
    const p = await r.json();
    const poi = p.point_of_interaction || {};
    return (p.description || p.statement_descriptor || (poi.business_info && poi.business_info.sub_unit) || '').trim();
  } catch (e) { return ''; }
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!TOKEN) return res.status(503).json({ error: 'sin_token' });
  if (req.query && req.query.debug) return debug(res);
  try {
    // 1) One-time report configuration
    let r = await call(R + '/config');
    if (r.status === 404) {
      r = await call(R + '/config', {
        method: 'POST',
        body: JSON.stringify({
          file_name_prefix: 'mi-semana', display_timezone: 'GMT-03', report_translation: 'en', separator: ';',
          include_withdrawal_at_end: false, execute_after_withdrawal: false,
          columns: COLS.map(key => ({ key })), frequency: { type: 'monthly', value: 1, hour: 0 },
        }),
      });
      if (!r.ok) return res.status(502).json({ error: 'config', status: r.status, detail: (await r.text()).slice(0, 300) });
    } else if (!r.ok) {
      return res.status(502).json({ error: 'config', status: r.status, detail: (await r.text()).slice(0, 300) });
    }

    // 2) Most recent report made by us
    r = await call(R + '/list');
    if (!r.ok) return res.status(502).json({ error: 'list', status: r.status, detail: (await r.text()).slice(0, 300) });
    const list = (await r.json()) || [];
    const recent = (Array.isArray(list) ? list : (list.results || [])).sort((a, b) => when(b) - when(a))
      .find(x => Date.now() - when(x) < FRESH_MS);

    if (!recent) {
      const end = new Date(Date.now() - 60e3).toISOString().replace(/\.\d+Z$/, 'Z');
      const begin = new Date(Math.max(Date.parse(DESDE), Date.now() - 20 * 864e5)).toISOString().replace(/\.\d+Z$/, 'Z');
      r = await call(R, { method: 'POST', body: JSON.stringify({ begin_date: begin, end_date: end }) });
      return res.status(200).json({ pendiente: true, creado: r.status });
    }
    if (!recent.file_name) return res.status(200).json({ pendiente: true, estado: recent.status || '' });

    // 3) Download and keep only money that went out
    r = await call(R + '/' + encodeURIComponent(recent.file_name));
    if (!r.ok) return res.status(200).json({ pendiente: true, estado: 'descarga ' + r.status });
    const rows = parseCsv(await r.text());
    const movs = [];
    for (const x of rows) {
      const type = (x.RECORD_TYPE || '').toLowerCase();
      if (type && type !== 'release') continue;
      const out = num(x.NET_DEBIT_AMOUNT) || (num(x.NET_CREDIT_AMOUNT) < 0 ? -num(x.NET_CREDIT_AMOUNT) : 0);
      if (!(out > 0) || !x.DATE) continue;
      const desc = (x.DESCRIPTION || '').toLowerCase();
      movs.push({ id: x.SOURCE_ID || (x.DATE + '|' + out), fecha: x.DATE.slice(0, 10), monto: Math.round(out * 100) / 100, detalle: ES[desc] || x.DESCRIPTION || 'MP' });
    }
    // Try to put a name on the most recent ones
    const some = movs.slice(-25);
    const names = await Promise.all(some.map(m => (m.id && /^\d+$/.test(m.id) ? name(m.id) : '')));
    some.forEach((m, i) => { if (names[i]) m.detalle = names[i]; });
    return res.status(200).json({ movs, desde: recent.begin_date, hasta: recent.end_date });
  } catch (e) {
    return res.status(502).json({ error: 'mp', detail: String(e && e.message || e).slice(0, 300) });
  }
};

// ?debug=1: compact look at what MP returns, to pick the best source of real expenses
async function debug(res) {
  const out = {};
  const j = async u => { try { const r = await call(u); return r.ok ? await r.json() : { status: r.status }; } catch (e) { return { err: String(e.message) }; } };
  const me = await j(API + '/users/me'); out.me = me.id || me;
  const end = new Date().toISOString().replace(/\.\d+Z$/, '.000-00:00');
  const begin = new Date(Date.now() - 4 * 864e5).toISOString().replace(/\.\d+Z$/, '.000-00:00');
  const q = 'sort=date_created&criteria=desc&limit=12&range=date_created&begin_date=' + encodeURIComponent(begin) + '&end_date=' + encodeURIComponent(end);
  const pick = p => [p.id, (p.date_created || '').slice(5, 16), p.transaction_amount, p.operation_type, p.payment_type_id, p.payer && p.payer.id === out.me ? 'YO_PAGO' : 'ME_PAGAN', (p.description || '').slice(0, 30), (p.collector && p.collector.id) || p.collector_id];
  const a = await j(API + '/v1/payments/search?' + q); out.todos = a.results ? a.results.map(pick) : a;
  const b = await j(API + '/v1/payments/search?' + q + '&payer.id=' + out.me); out.como_pagador = b.results ? b.results.map(pick) : b;
  return res.status(200).json(out);
}
