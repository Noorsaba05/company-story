const $ = id => document.getElementById(id);
const UNITS = {rupees: 1e-5, lakhs: 1, crores: 100};
const MAX_BYTES = 5 * 1024 * 1024, MAX_RECORDS = 5000;
const fmt = n => Math.abs(n).toLocaleString('en-IN', {maximumFractionDigits: 2});
const signed = n => (n < 0 ? '−' : '') + fmt(n);
const money = n => `₹${fmt(n)} lakh`;
const fy = y => `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
const list = a => a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a.at(-1);
const num = v => typeof v === 'number' && Number.isFinite(v);

/* ---------- loading ---------- */
function parse(text) {
  if (!text.trim()) throw Error('This file is empty. Choose another file.');
  let data;
  try { data = JSON.parse(text); } catch { throw Error("This isn't a valid JSON file."); }
  if (!Array.isArray(data?.filings)) throw Error('This file has no list of filings.');
  if (!data.filings.length) throw Error('This file has no filings. Choose another file.');
  if (data.filings.length > MAX_RECORDS) throw Error('This file has more than 5,000 filings.');
  return data;
}

/* ---------- cleaning ---------- */
function readDate(s) {
  let m, y, mo, d;
  if ((m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(s))) [, y, mo, d] = m;
  else if ((m = /^(\d\d)\/(\d\d)\/(\d{4})$/.exec(s))) [, d, mo, y] = m;
  else return null;
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCMonth() === mo - 1 && date.getUTCDate() === +d ? date.toISOString().slice(0, 10) : null;
}
const yearOfDate = d => +d.slice(0, 4) - (+d.slice(5, 7) < 4 ? 1 : 0);
function yearOfLabel(s) {
  const m = /^(\d{4})-(\d\d)$/.exec(s);
  return m && (+m[1] + 1) % 100 === +m[2] && m[1] >= 1900 && m[1] <= 2100 ? +m[1] : null;
}

function clean(data) {
  const warnings = [], fixes = [], seen = new Set(), records = [], ids = {};
  const warn = (text, year = null) => warnings.push({text, year});

  data.filings.forEach((raw, i) => {
    if (!raw || !raw.id || !raw.form) return warn(`Record ${i + 1} skipped: no ID or form.`);
    const r = {...raw, date: readDate(raw.filed)};
    if (!r.date) warn(`${r.id}: filing date "${raw.filed}" can't be read.`);
    if (r.form === 'Accounts') {
      r.year = yearOfLabel(r.financial_year);
      if (r.year === null) return warn(`${r.id} skipped: unreadable financial year.`);
      const factor = Object.hasOwn(UNITS, r.unit) ? UNITS[r.unit] : null;
      if (!factor) warn(`${r.id}: unknown unit, so its figures are left out.`, r.year);
      for (const k of ['revenue', 'profit']) {
        const ok = num(raw[k]) && (k === 'profit' || raw[k] >= 0);
        if (!ok) warn(`${r.id}: ${k} is missing or unusable.`, r.year);
        r[k] = ok && factor ? +(raw[k] * factor).toFixed(5) : null;
      }
      if (factor && r.unit !== 'lakhs') fixes.push(`${r.id}: converted from ${r.unit} to lakhs.`);
    } else r.year = r.date ? yearOfDate(r.date) : null;

    const same = {...r, filed: r.date ?? raw.filed, unit: r.revenue === undefined ? r.unit : null};
    const key = JSON.stringify(Object.keys(same).sort().map(k => [k, same[k]]));
    if (seen.has(key)) return fixes.push(`${r.id}: exact duplicate removed.`);
    seen.add(key);
    records.push(r);
    (ids[r.id] ||= []).push(r);
  });

  for (const [id, group] of Object.entries(ids)) if (group.length > 1) {
    warn(`${id} appears ${group.length} times with different details.`, group[0].year);
    group.forEach(r => r.clash = true);
  }

  const years = {};
  const accounts = records.filter(r => r.form === 'Accounts').sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  for (const r of accounts) (years[r.year] ||= {all: []}).all.push(r);
  for (const [y, v] of Object.entries(years)) {
    const last = v.all.at(-1);
    const differ = new Set(v.all.map(r => `${r.revenue}|${r.profit}`)).size > 1;
    const revised = differ && v.all.every(r => r.date) && /revised/i.test(last.note || '') && v.all.at(-2).date < last.date;
    if (v.all.some(r => r.clash) || (differ && !revised)) {
      v.conflict = true;
      warn(`Accounts for ${fy(+y)} conflict, so no figures are shown.`, +y);
      continue;
    }
    Object.assign(v, {revenue: last.revenue, profit: last.profit, id: last.id, unit: last.unit, raw: data.filings.find(f => f?.id === last.id && f.financial_year === last.financial_year)});
    if (revised) {
      v.old = v.all.at(-2);
      warn(`${fy(+y)} accounts were revised. The later filing (${last.id}) is used.`, +y);
    }
  }

  // Likely wrong unit: judged on the filed figures, then applied
  const wrong = Object.keys(years).map(Number).filter(y => {
    const v = years[y], p = years[y - 1]?.revenue, n = years[y + 1]?.revenue, x = v.revenue;
    return v.unit === 'lakhs' && x > 0 && p > 0 && n > 0 && Math.max(p, n) / Math.min(p, n) <= 5 &&
      p >= 20 * x && n >= 20 * x && [p, n].every(o => x * 100 / o <= 1.5 && o / (x * 100) <= 1.5);
  });
  for (const y of wrong) {
    const v = years[y];
    v.assumed = true;
    v.revenue *= 100;
    if (v.profit !== null) v.profit *= 100;
    warn(`${fy(y)} revenue: ${shown(v, 'revenue')}.`, y);
  }

  const keys = Object.keys(years).map(Number).sort((a, b) => a - b);
  const range = [];
  if (keys.length) for (let y = keys[0]; y <= keys.at(-1); y++) range.push(y);
  for (const y of range) {
    if (!years[y]) warn(`Accounts for ${fy(y)} are not in this data.`, y);
    const a = years[y]?.revenue, b = years[y - 1]?.revenue;
    if (a != null && b != null && Math.max(a, b) > 0 && Math.max(a, b) >= 10 * Math.min(a, b))
      warn(`Revenue changes 10 times or more in ${fy(y)}. Please verify.`, y);
  }
  const returns = new Set(records.filter(r => r.form === 'Annual return').map(r => yearOfLabel(r.financial_year)));
  const noReturn = range.filter(y => !returns.has(y));
  if (noReturn.length) warn(`Annual returns not in this data: ${list(noReturn.map(fy))}.`);

  const events = records.filter(r => r.form !== 'Accounts').sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  const loans = events.filter(e => e.form === 'Loan registered');
  for (const e of events.filter(e => e.form === 'Loan repaid')) {
    const loan = loans.find(l => !l.repaid && l.lender === e.lender && l.amount_inr === e.amount_inr);
    if (!loan) warn(`${e.id}: repayment with no matching loan in this data.`, e.year);
    else {
      loan.repaid = e;
      if (e.date && loan.date && e.date < loan.date) warn(`The repayment (${e.id}) is dated before its loan (${loan.id}). Please verify.`, e.year);
    }
  }

  const start = events.find(e => e.form === 'Incorporation');
  const directors = new Set(Array.isArray(start?.directors) ? start.directors : []);
  for (const e of events) {
    if (e.form === 'Director left' && !directors.delete(e.name)) warn(`${e.id}: ${e.name} left but wasn't listed as a director.`, e.year);
    if (e.form === 'Director joined') {
      if (directors.has(e.name)) warn(`${e.id}: ${e.name} was already a director.`, e.year);
      directors.add(e.name);
    }
  }
  const part = start?.date && yearOfDate(start.date) === keys[0] && !start.date.endsWith('-04-01') ? keys[0] : null;
  return {company: String(data.company || 'Unnamed company'), note: data.note, years, range, events, loans, directors: [...directors], part, warnings, fixes};
}

/* ---------- writing sentences ---------- */
function shown(v, k) {
  if (v[k] === null) return 'not given';
  const value = (v[k] < 0 ? '−' : '') + money(v[k]);
  return v.assumed ? `${value}, assumed crores (filed as ${v.raw[k]} lakhs)` : value;
}

function headline(c) {
  const usable = c.range.filter(y => c.years[y]?.revenue != null);
  const full = usable.filter(y => y !== c.part);
  if (!usable.length) return 'There are no usable revenue figures in this data.';
  if (!full.length) return `Revenue was ${money(c.years[usable[0]].revenue)} in ${fy(usable[0])}, a part year.`;
  const A = full[0], B = full.at(-1), a = c.years[A].revenue, b = c.years[B].revenue;
  const mark = c.years[A].assumed || c.years[B].assumed ? ' (uses an assumed unit)' : '';
  if (A === B) return `Revenue was ${money(a)} in ${fy(A)}${mark}.`;
  const span = `between ${fy(A)} and ${fy(B)}${mark}.`;
  if (a === b) return a === 0 ? `Revenue was zero ${span.replace('between', 'in both')}` : `Revenue stayed flat at ${money(a)} ${span}`;
  if (a === 0) return `Revenue rose from zero to ${money(b)} ${span}`;
  if (b === 0) return `Revenue fell from ${money(a)} to zero ${span}`;
  const pct = (b - a) / a * 100;
  if (Math.abs(pct) < 1) return `Revenue stayed about flat ${span}`;
  if (b >= 2 * a) return `Revenue grew ${fmt(+(b / a).toFixed(1))} times ${span}`;
  return `Revenue ${pct > 0 ? 'rose' : 'fell'} ${fmt(Math.round(Math.abs(pct)))}% ${span}`;
}

const result = v => v.profit === null ? 'profit was not given' : v.profit === 0 ? 'it broke even' :
  `${v.profit > 0 ? 'profit was' : 'the loss was'} ${v.assumed ? shown(v, 'profit').replace('−', '') : money(v.profit)}`;

function summary(c) {
  const all = c.range.filter(y => c.years[y]);
  if (!all.length) return 'No accounts are in this data.';
  const y = all.at(-1), v = c.years[y];
  const latest = v.conflict ? `The latest accounts (${fy(y)}) conflict.` :
    `Latest in this data, ${fy(y)}: revenue was ${shown(v, 'revenue')}; ${result(v)}.`;
  const known = all.filter(y => c.years[y].profit != null), losses = known.filter(y => c.years[y].profit < 0);
  const lossText = losses.length ? `It lost money in ${list(losses.map(fy))}.` :
    known.length ? 'No losses in the profit figures available.' : 'No profit figures are available.';
  return `${latest} ${lossText}`;
}

function eventText(e, c) {
  const rs = v => num(v) ? money(v / 1e5) : 'an unstated amount';
  switch (e.form) {
    case 'Incorporation': return `${c.company} was set up${Array.isArray(e.directors) && e.directors.length ? ' by ' + list(e.directors) : ''} with ${rs(e.capital_inr)} capital.`;
    case 'Share allotment': return `It raised ${rs(e.raised_inr)} by issuing ${num(e.shares) ? fmt(e.shares) : 'new'} shares.`;
    case 'Loan registered': return `A loan of ${rs(e.amount_inr)} from ${e.lender || 'an unnamed lender'} was recorded.`;
    case 'Loan repaid': return `A repayment of ${rs(e.amount_inr)} to ${e.lender || 'an unnamed lender'} was recorded.`;
    case 'Director joined': return `${e.name} joined as director.`;
    case 'Director left': return `${e.name} left as director.`;
    case 'Annual return': return num(e.shareholders) ? `The annual return for ${e.financial_year} listed ${fmt(e.shareholders)} shareholders.` : 'An annual return was filed.';
    default: return `Another filing was made: ${e.form}.`;
  }
}

/* ---------- drawing ---------- */
function add(parent, tag, text, cls) {
  const el = document.createElement(tag);
  el.textContent = text;
  if (cls) el.className = cls;
  parent.append(el);
  return el;
}

function chart(el, c, key) {
  const values = c.range.map(y => c.years[y]?.[key]).filter(v => v != null);
  const max = Math.max(0, ...values), min = Math.min(0, ...values), H = 120, span = max - min || 1;
  const zero = 30 + max / span * H, width = Math.max(1, c.range.length) * 52;
  const colour = v => v < 0 ? 'var(--red)' : key === 'revenue' ? 'var(--blue)' : 'var(--green)';
  const bars = c.range.map((y, i) => {
    const year = c.years[y], v = year?.[key], x = i * 52 + 26;
    const text = (s, ty) => `<text x="${x}" y="${ty}">${s}</text>`;
    let out = text(fy(y), 190) + (y === c.part ? text('part year', 202) : '');
    if (v == null) return out + `<rect x="${x - 20}" y="${zero - 30}" width="40" height="30" fill="none" stroke="var(--mute)" stroke-dasharray="3"/>` + text(year?.conflict ? 'Unclear' : 'No data', zero - 12);
    const h = Math.abs(v) / span * H, top = v < 0 ? zero : zero - h;
    out += `<rect x="${x - 18}" y="${top}" width="36" height="${h}" fill="${colour(v)}"${year.assumed ? ' opacity=".45" stroke="var(--amber)" stroke-width="2" stroke-dasharray="4"' : ''}/>`;
    out += text(signed(v), v < 0 ? top + h + 12 : top - 4);
    if (v < 0) out += text('Loss', top + h + 24);
    if (year.assumed) out += text('Assumed', v < 0 ? zero - 4 : top - 16);
    return out;
  }).join('');
  el.innerHTML = `<svg width="${width}" height="206" role="img" aria-label="${key} by year">${bars}<line x1="0" x2="${width}" y1="${zero}" y2="${zero}" stroke="var(--mute)"/></svg>`;
  el.scrollLeft = width;
}

function render(c) {
  $('page').hidden = false;
  $('company').textContent = c.company;
  $('source').textContent = c.note || '';
  $('headline').textContent = headline(c);
  $('summary').textContent = summary(c);
  $('skip').textContent = c.part !== null ? `${fy(c.part)} is left out of the comparison: the company was set up partway through it.` : '';
  for (const id of ['story', 'facts', 'warnings', 'fixes', 'assumed']) $(id).replaceChildren();
  chart($('revenue'), c, 'revenue');
  chart($('profit'), c, 'profit');
  for (const y of c.range) if (c.years[y]?.assumed)
    add($('assumed'), 'p', `${fy(y)}: revenue ${shown(c.years[y], 'revenue')}; profit ${shown(c.years[y], 'profit')}.`);

  const all = [...new Set([...c.range, ...c.events.map(e => e.year)])].sort((a, b) => (a ?? 1e9) - (b ?? 1e9));
  for (const y of all) {
    add($('story'), 'h4', y === null ? 'Date unreadable' : fy(y) + (y === c.part ? ' (part year)' : ''));
    const events = c.events.filter(e => e.year === y), done = new Set();
    for (const e of events) {
      if (done.has(e)) continue;
      const join = e.form === 'Director left' && events.find(j => j.form === 'Director joined' && j.date === e.date && !done.has(j));
      if (join) done.add(join);
      add($('story'), 'div', join ? `${join.name} replaced ${e.name} as director.` : eventText(e, c));
    }
    const v = c.years[y];
    if (v && !v.conflict) {
      add($('story'), 'div', `Revenue was ${shown(v, 'revenue')}, and ${result(v)}.`);
      if (v.old) add($('story'), 'div', `Before revision: revenue ${shown(v.old, 'revenue')}, profit ${shown(v.old, 'profit')}.`, 'small');
      add($('story'), 'div', `From filing ${v.id}`, 'small');
    } else if (c.range.includes(y) && !v) add($('story'), 'div', 'Accounts for this year are not in this data.');
    for (const w of c.warnings.filter(w => y !== null && w.year === y)) add($('story'), 'div', w.text, 'warn');
  }

  const holders = c.events.filter(e => e.form === 'Annual return' && num(e.shareholders)).at(-1);
  const raised = c.events.filter(e => e.form === 'Share allotment' && num(e.raised_inr)).reduce((s, e) => s + e.raised_inr, 0);
  const fact = t => add($('facts'), 'li', t);
  fact(c.directors.length ? `Directors, going by these filings: ${list(c.directors)}.` : 'No directors can be worked out from this data.');
  if (holders) fact(`Shareholders: ${fmt(holders.shareholders)} (${holders.financial_year} return).`);
  if (raised) fact(`Money raised from shares: ${money(raised / 1e5)}.`);
  for (const l of c.loans) fact(`${eventText(l, c)} ${l.repaid ? `Repayment filed ${l.repaid.date || 'on an unreadable date'}${l.repaid.date < l.date ? ', before the loan; please verify' : ''}.` : 'No repayment in this data.'}`);

  c.warnings.forEach(w => add($('warnings'), 'li', w.text));
  c.fixes.forEach(t => add($('fixes'), 'li', t));
  $('care').hidden = !c.warnings.length;
}

/* ---------- start ---------- */
let current = '';
function show(text, name) {
  render(clean(parse(text)));
  current = name;
  $('error').textContent = '';
}
const fail = e => {
  $('error').textContent = e.message + (current ? ` Still showing ${current}.` : '');
  scrollTo(0, 0);
};
$('file').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    if (file.size > MAX_BYTES) throw Error('This file is larger than 5 MB.');
    show(await file.text(), file.name);
    scrollTo(0, 0);
  } catch (err) { fail(err); }
});
fetch('filings.json')
  .then(r => { if (!r.ok) throw Error(); return r.text(); })
  .then(t => { if (!current) show(t, 'the sample data'); })
  .catch(() => fail(Error("The sample data couldn't load. You can upload a file below.")));
