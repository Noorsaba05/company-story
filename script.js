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
  const warn = (text, year = null, badge = 'Check data') => warnings.push({text, year, badge});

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
    } else if (r.form === 'Annual return') {
      r.year = yearOfLabel(r.financial_year);
      if (r.year === null) warn(`${r.id}: unreadable financial year.`);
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
      warn(`Accounts for ${fy(+y)} conflict, so no figures are shown.`, +y, 'Figures conflict');
      continue;
    }
    Object.assign(v, {revenue: last.revenue, profit: last.profit, id: last.id, unit: last.unit, raw: data.filings.find(f => f?.id === last.id && f.financial_year === last.financial_year)});
    if (revised) {
      v.old = v.all.at(-2);
      warn(`${fy(+y)} accounts were revised. The later filing (${last.id}) is used.`, +y, 'Revised');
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
    warn(`${fy(y)}: revenue ${shown(v, 'revenue')}; profit ${shown(v, 'profit')}.`, y, 'Assumed unit');
  }

  const keys = Object.keys(years).map(Number).sort((a, b) => a - b);
  const range = [];
  if (keys.length) for (let y = keys[0]; y <= keys.at(-1); y++) range.push(y);
  for (const y of range) {
    if (!years[y]) warn(`Accounts for ${fy(y)} are not in this data.`, y, 'No accounts');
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
      if (e.date && loan.date && e.date < loan.date) warn(`The repayment (${e.id}) is dated before its loan (${loan.id}). Please verify.`, e.year, 'Check loan date');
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
  const accounts = c.range.filter(y => c.years[y]);
  if (full.length < 2) return accounts.length === 1 ? `One year of accounts so far: ${fy(accounts[0])}.` : 'Not enough full years to compare revenue yet.';
  const A = full[0], B = full.at(-1), a = c.years[A].revenue, b = c.years[B].revenue;
  const mark = c.years[A].assumed || c.years[B].assumed ? ' (uses an assumed unit)' : '';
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

function cards(c) {
  const y = c.range.filter(y => c.years[y]).at(-1), v = c.years[y], known = c.range.filter(y => c.years[y]?.profit != null);
  const losses = known.filter(y => c.years[y].profit < 0);
  const figure = (k, name) => {
    if (y === undefined) return [name, 'Not in data'];
    const n = v[k], label = `${k === 'profit' && n < 0 ? 'Loss' : name}, ${fy(y)}`;
    if (v.conflict) return [label, 'Unclear', 'The filed figures conflict.'];
    if (n === null) return [label, 'Not given'];
    const note = v.assumed ? 'Assumed unit' : '';
    const tone = k === 'profit' ? (n < 0 ? 'red' : n > 0 ? 'green' : '') : '';
    return [label, k === 'profit' && n === 0 ? 'Broke even' : money(n), note, tone];
  };
  return [figure('revenue', 'Revenue'), figure('profit', 'Profit'),
    ['Loss-making years', !known.length ? 'Unknown' : losses.length ? list(losses.map(fy)) : 'None',
      known.length && !losses.length ? 'In the profit figures available' : '', losses.length ? 'loss' : '']];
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
    case 'Annual return': return num(e.shareholders) ? `${fmt(e.shareholders)} shareholders reported.` : 'An annual return was filed.';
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
  const W = el.clientWidth, n = c.range.length, col = W / (n || 1), ph = W > 600 ? 220 : 160, top = 40;
  const vals = c.range.map(y => c.years[y]?.[key] ?? null);
  const real = vals.filter(v => v !== null);
  const max = Math.max(0, ...real), min = Math.min(0, ...real), span = max - min || 1;
  const py = v => top + (max - v) / span * ph, zero = py(0), height = top + ph + 96;
  const x = i => col * (i + .5), boxes = [];
  let shapes = '', labels = '';
  // Draws a label only if it fits without covering another one
  const label = (lines, cx, y, cls = '') => {
    const w = Math.max(...lines.map(t => t.length)) * 6.5;
    const at = Math.min(Math.max(cx, w / 2 + 2), W - w / 2 - 2);
    const box = [at - w / 2 - 1, at + w / 2 + 1, y - 12, y + (lines.length - 1) * 14 + 3];
    if (boxes.some(o => box[0] < o[1] && box[1] > o[0] && box[2] < o[3] && box[3] > o[2])) return;
    boxes.push(box);
    labels += lines.map((t, i) => `<text class="${cls}" x="${at}" y="${y + i * 14}">${t}</text>`).join('');
  };

  c.range.forEach((yr, i) => {
    const v = vals[i], assumed = c.years[yr]?.assumed;
    if (v === null) {
      shapes += `<rect x="${col * i + 1}" y="${top}" width="${Math.max(col - 2, 1)}" height="${ph}" fill="var(--bg)"/>`;
      return;
    }
    if (key === 'profit') {
      const w = Math.min(col * .65, 56);
      shapes += `<rect x="${x(i) - w / 2}" y="${Math.min(py(v), zero)}" width="${w}" height="${Math.abs(py(v) - zero)}" rx="2" fill="var(--${v < 0 ? 'red' : 'green'})"${assumed ? ' opacity=".5" stroke="var(--amber)" stroke-width="2" stroke-dasharray="4"' : ''}/>`;
      return;
    }
    if (vals[i - 1] != null) {
      const dashed = assumed || c.years[c.range[i - 1]]?.assumed;
      shapes += `<line x1="${x(i - 1)}" y1="${py(vals[i - 1])}" x2="${x(i)}" y2="${py(v)}" stroke="var(--brand)" stroke-width="3"${dashed ? ' stroke-dasharray="6 4"' : ''}/>`;
    }
  });
  if (key === 'revenue') vals.forEach((v, i) => {
    if (v === null) return;
    const X = x(i), Y = py(v);
    shapes += c.years[c.range[i]].assumed
      ? `<path d="M${X} ${Y - 8}l8 8-8 8-8-8z" fill="var(--card)" stroke="var(--amber)" stroke-width="3"/>`
      : `<circle cx="${X}" cy="${Y}" r="${col < 20 ? 3 : 5}" fill="var(--brand)"/>`;
  });

  const all = vals.map((_, i) => i);
  const important = [n - 1, ...all.filter(i => c.years[c.range[i]]?.assumed), 0, vals.indexOf(max), vals.indexOf(min), ...all.reverse()];
  for (const i of new Set(important)) {
    const v = vals[i];
    if (i < 0 || v === undefined) continue;
    if (v === null) { if (col >= 56) label([c.years[c.range[i]]?.conflict ? 'Unclear' : 'No data'], x(i), top + ph / 2); continue; }
    const lines = [signed(v)];
    if (c.years[c.range[i]].assumed) lines.unshift('Assumed');
    label(lines, x(i), v < 0 ? py(v) + 16 : py(v) - 12 - (lines.length - 1) * 14, v < 0 ? 'loss' : '');
  }
  const isLoss = i => key === 'profit' && vals[i] < 0;
  const lossYears = vals.map((_, i) => i).filter(isLoss);
  for (const i of new Set([...lossYears, n - 1, 0, ...vals.map((_, i) => n - 1 - i)])) if (i >= 0) {
    const yr = c.range[i];
    label([col < 56 ? fy(yr).slice(2) : fy(yr), ...(isLoss(i) ? ['Loss'] : []), ...(yr === c.part && col >= 62 ? ['part year'] : [])], x(i), top + ph + 60, isLoss(i) ? 'loss' : '');
  }
  el.innerHTML = `<svg width="${W}" height="${height}" role="img" aria-label="${key} by financial year">${shapes}<line x1="0" x2="${W}" y1="${zero}" y2="${zero}" stroke="var(--mute)"/>${labels}</svg>`;
}

let drawn;
function charts() {
  const oneYear = drawn.range.length === 1;
  for (const id of ['revenue', 'profit']) $(id).closest('section').hidden = oneYear;
  if (oneYear) return;
  chart($('revenue'), drawn, 'revenue');
  chart($('profit'), drawn, 'profit');
}
addEventListener('resize', () => drawn && charts());

function render(c) {
  drawn = c;
  $('page').hidden = false;
  $('company').textContent = c.company;
  $('source').textContent = c.note || '';
  $('headline').textContent = headline(c);
  const compared = c.range.filter(y => y !== c.part && c.years[y]?.revenue != null).length > 1;
  $('skip').textContent = compared && c.part !== null ? `${fy(c.part)} is left out of the comparison: the company was set up partway through it.` : '';
  for (const id of ['cards', 'story', 'facts', 'warnings', 'fixes']) $(id).replaceChildren();
  for (const [name, value, note, tone] of cards(c)) {
    const card = add($('cards'), 'div', '', `card ${tone === 'loss' ? 'loss' : ''}`);
    add(card, 'span', name, 'small');
    const big = add(card, 'strong', value, `value ${tone || ''}`);
    big.style.setProperty('--n', value.length);
    if (note) add(card, 'span', note, 'small');
  }
  const jump = add($('cards'), 'a', '', 'card alert');
  jump.href = '#checks';
  add(jump, 'span', 'Data warnings', 'small');
  add(jump, 'strong', String(c.warnings.length), 'value').style.setProperty('--n', 3);
  add(jump, 'span', c.warnings.length ? 'See the list' : 'None found', 'small');
  charts();
  const assumed = c.range.filter(y => c.years[y]?.assumed);
  $('legend').textContent = [c.range.some(y => c.years[y]?.revenue == null) && 'Shaded: no usable figure.',
    assumed.length && 'Diamond and dashed line: assumed unit.'].filter(Boolean).join(' ');

  const all = [...new Set([...c.range, ...c.events.map(e => e.year)])].sort((a, b) => (a ?? 1e9) - (b ?? 1e9));
  for (const y of all) {
    const item = add($('story'), 'li', '');
    add(item, 'h4', y === null ? 'Year unclear' : fy(y) + (y === c.part ? ' (part year)' : ''));
    const events = c.events.filter(e => e.year === y), done = new Set();
    for (const e of events) {
      if (done.has(e)) continue;
      const join = e.form === 'Director left' && events.find(j => j.form === 'Director joined' && j.date === e.date && !done.has(j));
      if (join) done.add(join);
      add(item, 'div', join ? `${join.name} replaced ${e.name} as director.` : eventText(e, c));
    }
    const v = c.years[y];
    if (v && !v.conflict) {
      add(item, 'div', `Revenue was ${shown({...v, assumed: false}, 'revenue')}, and ${result({...v, assumed: false})}.`);
      if (v.old) add(item, 'div', `Before revision: revenue ${shown(v.old, 'revenue')}, profit ${shown(v.old, 'profit')}.`, 'small');
      add(item, 'div', `From filing ${v.id}`, 'small');
    }
    const lost = v?.profit < 0;
    if (lost) item.className = 'loss';
    const badges = new Set(c.warnings.filter(w => y !== null && w.year === y).map(w => w.badge));
    if (lost) add(item, 'span', 'Loss', 'badge red');
    for (const b of badges) add(item, 'span', b, 'badge');
  }

  const holders = c.events.filter(e => e.form === 'Annual return' && num(e.shareholders)).at(-1);
  const raised = c.events.filter(e => e.form === 'Share allotment' && num(e.raised_inr)).reduce((s, e) => s + e.raised_inr, 0);
  const fact = t => add($('facts'), 'li', t);
  fact(c.directors.length ? `Directors, going by these filings: ${list(c.directors)}.` : 'No directors can be worked out from this data.');
  if (holders) fact(`Shareholders: ${fmt(holders.shareholders)} (${holders.financial_year} return).`);
  if (raised) fact(`Money raised from shares: ${money(raised / 1e5)}.`);
  for (const l of c.loans) fact(`${eventText(l, c)} ${l.repaid ? `Repayment filed ${l.repaid.date || 'on an unreadable date'}.` : 'No repayment in this data.'}`);

  c.warnings.forEach(w => add($('warnings'), 'li', w.text));
  c.fixes.forEach(t => add($('fixes'), 'li', t));
  $('fixes').hidden = $('fixes').previousElementSibling.hidden = !c.fixes.length;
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