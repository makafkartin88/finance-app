import { escHtml, jsArg, safeUrl } from './html.js';
import { GAS_URL, CATEGORIES } from './config.js';
import { state } from './state.js';
import { parseRow, fetchSheet, postJson } from './utils.js';
import { ACCT_RE, normAccount, guessCategory, isSavingsTransfer, matchDuplicates, mbankSheetRow } from './mbank-core.js';
import { toast, boot } from './app.js';

// Heslo k PDF výpisu — jen localStorage, nikdy v kódu (repo je veřejné)
const MBANK_PWD_KEY = 'mbankPdfPwd';

/* ── MODAL CONTROL ── */
export function openMbankImport() {
  document.getElementById('mbankResults').style.display = 'none';
  document.getElementById('mbankStatus').style.display = 'none';
  document.getElementById('mbankModal').style.display = 'flex';
}
export function closeMbankImport() {
  document.getElementById('mbankModal').style.display = 'none';
}

/* ── DRAG-DROP ── */
export function mbankDov(e) { e.preventDefault(); document.getElementById('mbankZone').classList.add('over'); }
export function mbankDol()  { document.getElementById('mbankZone').classList.remove('over'); }
export function mbankDod(e) { e.preventDefault(); mbankDol(); const f = e.dataTransfer.files[0]; if (f) procMbankFile(f); }
export function onMbankFile(e) { const f = e.target.files[0]; if (f) procMbankFile(f); }

/* ── MAIN PROCESSOR ──
   `src` je buď File (drag-drop / výběr souboru), nebo ArrayBuffer
   (stažení z Disku přes GAS — viz importMbankFromDrive). */
async function procMbankFile(src, srcName) {
  const status  = document.getElementById('mbankStatus');
  const results = document.getElementById('mbankResults');
  status.style.display = 'block';
  results.style.display = 'none';
  status.innerHTML = `<div class="card" style="text-align:center;padding:20px;color:var(--text2)">
    <div style="width:28px;height:28px;border:2px solid rgba(55,138,221,.3);border-top-color:var(--blue);border-radius:50%;margin:0 auto 10px;animation:spin .8s linear infinite"></div>
    Čtu PDF výpis…
  </div>`;

  const fname = srcName || src.name;
  if (!state._mbankImportFile) state._mbankImportFile = fname;

  try {
    const arrayBuffer = src instanceof ArrayBuffer ? src : await src.arrayBuffer();
    const allItems = await readMbankPdf(arrayBuffer, true);
    const rows = parseMbankItems(allItems);
    if (!rows.length) throw new Error('Nenalezeny žádné transakce. Ověř že nahráváš výpis z mBank (ne jiný dokument).');

    status.style.display = 'none';
    showMbankPreview(rows, fname);
  } catch(e) {
    status.innerHTML = `<div class="card" style="border-color:var(--red);padding:16px">
      <p style="color:var(--red);font-weight:600">Chyba: ${e.message}</p>
      <p style="color:var(--text2);font-size:12px;margin-top:6px">Ujisti se, že nahráváš PDF výpis z mBank a zadal správné heslo.</p>
    </div>`;
  }
}

/* PDF → textové položky s pozicí. Heslo: z pole v modalu, jinak zapamatované
   z minula (localStorage — repo je veřejné, heslo tedy NIKDY do kódu ani na
   server). interactive=false (automatický import): bez zapamatovaného nebo
   při špatném hesle se nic neptá a skončí chybou → výpis zůstane v banneru. */
async function readMbankPdf(arrayBuffer, interactive) {
  if (typeof pdfjsLib === 'undefined') throw new Error('pdf.js se nepodařilo načíst — zkontroluj internetové připojení');
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  const password = (interactive && document.getElementById('mbankPassword')?.value)
    || localStorage.getItem(MBANK_PWD_KEY) || '';
  const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer, isEvalSupported: false, password: password || undefined });
  let usedPwd = password;
  loadingTask.onPassword = (updateCallback, reason) => {
    if (!interactive) throw new Error('výpis je zaheslovaný a heslo není v tomhle prohlížeči uložené');
    const msg = reason === 2 ? 'Nesprávné heslo, zadej znovu:' : 'Zadej heslo k PDF výpisu:';
    const pwd = prompt(msg);
    if (pwd !== null) { usedPwd = pwd; updateCallback(pwd); }
    else throw new Error('Import zrušen — heslo nebylo zadáno');
  };
  const pdf = await loadingTask.promise;
  if (usedPwd && interactive) localStorage.setItem(MBANK_PWD_KEY, usedPwd);
  const allItems = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const content = await (await pdf.getPage(p)).getTextContent();
    content.items.forEach(item => {
      if (item.str.trim()) allItems.push({ str: item.str, x: item.transform[4], y: item.transform[5], page: p });
    });
  }
  return allItems;
}

/* ── ČÍSLA ÚČTŮ (rozpoznání převodů Martin ↔ Šárka) ──
   Výpis uvádí protistranu ve tvaru "000000-1111111111/3030", uživatel si
   ale v nastavení může zapsat "1111111111/3030" — normalizace obojí srovná
   (zahodí mezery a vedoucí nuly v předčíslí i čísle). */
// "účty z nastavení" (jeden na řádek / oddělené čárkou) → Set normalizovaných
function acctSet(raw) {
  return new Set(String(raw || '').split(/[\n,;]+/).map(normAccount).filter(Boolean));
}

/* ── PDF PARSER ── (exportováno kvůli ověřitelnosti bez reálného PDF) */
export function parseMbankItems(items) {
  // Sort: page asc → Y desc (top of page = high Y in pdf.js) → X asc
  items.sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    if (Math.abs(a.y - b.y) > 3) return b.y - a.y;
    return a.x - b.x;
  });

  // Group into visual lines by Y proximity (tolerance ±4px)
  const lines = [];
  let prevY = null, prevPage = null, tokens = [];

  for (const item of items) {
    const sameRow = prevY !== null && item.page === prevPage && Math.abs(item.y - prevY) <= 4;
    if (sameRow) {
      tokens.push(item.str);
    } else {
      if (tokens.length) lines.push(tokens.join(' ').replace(/\s{2,}/g, ' ').trim());
      tokens    = [item.str];
      prevY     = item.y;
      prevPage  = item.page;
    }
  }
  if (tokens.length) lines.push(tokens.join(' ').replace(/\s{2,}/g, ' ').trim());

  // Czech currency: 1-3 digits, optional (space + exactly 3 digits), comma, 2 decimals
  const AMT   = '(-?\\d{1,3}(?:\\s\\d{3})*,\\d{2})';
  // Support both formats:
  //   Monthly:       "11 01.03.2026 01.03.2026 POPIS -502,89 880,67"  (with leading row number)
  //   Custom period: "01.03.2026 01.03.2026 POPIS -502,89 880,67"     (without row number)
  const txRe  = new RegExp(`^(?:\\d{1,3}\\s+)?(\\d{2}\\.\\d{2}\\.\\d{4})\\s+\\d{2}\\.\\d{2}\\.\\d{4}\\s+(.+?)\\s+${AMT}\\s+${AMT}\\s*$`);
  const headRe = /^(?:\d{1,3}\s+)?\d{2}\.\d{2}\.\d{4}/;
  const stopRe = /^(Konečný|Počáteční|Strana|Přehled|mBank\s+S\.|Prosíme|Č\.\s+Datum|Datum\s+za)/i;

  const transactions = [];
  const mAcc = acctSet(state.cfg.uctyMartin), sAcc = acctSet(state.cfg.uctySarka);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const m    = line.match(txRe);

    if (m) {
      const dateStr  = m[1];
      const mainDesc = m[2].trim();
      const amtStr   = m[3];

      // Collect continuation lines (sub-rows of the description cell)
      const cont = [];
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j].trim();
        if (headRe.test(next) || stopRe.test(next)) break;
        cont.push(next);
        j++;
      }
      i = j;

      const amt = parseFloat(amtStr.replace(/\s/g, '').replace(',', '.'));
      if (isNaN(amt) || amt === 0) continue;

      // Skip interest / withholding tax rows
      const full = (mainDesc + ' ' + cont.join(' ')).toUpperCase();
      if (full.includes('PŘIPSÁNÍ ÚROKŮ') || full.includes('DAŇ Z PŘIPSÁNÍ')) continue;

      // Skip internal own-account transfers:
      // 1) VLASTNÍ PŘEVOD — always between own mBank accounts
      // 2) Any incoming transfer where counterparty account is own mBank account (670100-xxxxxxxx/6210)
      const mainUp = mainDesc.toUpperCase();
      if (mainUp.startsWith('VLASTNÍ PŘEVOD')) { i = j; continue; }
      // Převod na/ze spořicího účtu (v obou směrech) není příjem ani výdaj.
      const cpAccAny = normAccount(cont.find(c => ACCT_RE.test(c)) || '');
      if (isSavingsTransfer(cpAccAny, state.cfg.bilanceUcet)) { i = j; continue; }

      const { popis, protistrana, metoda } = splitDesc(mainDesc, cont);
      // For PLATBA KARTOU cont structure differs — poznamka not applicable
      const poznamka = mainUp.startsWith('PLATBA KARTOU')
        ? ''
        : cont.slice(2).join(' ').replace(/\b[A-Z]{2}:\d+\b/g, '').trim();

      const txTyp = amt < 0 ? 'Výdaj' : 'Příjem';

      // Bilance Martin ↔ Šárka — pozná se podle účtu protistrany (kdekoli
      // v podřádcích, ne jen na fixní pozici). „osoba" = KDO POSLAL peníze,
      // což odpovídá konvenci u typu Vyrovnání (převod od Martina bilanci
      // zvyšuje, od Šárky snižuje) — u příjmu tedy majitel protiúčtu,
      // u výdaje majitel výpisu.
      const cpAcc = normAccount(cont.find(c => ACCT_RE.test(c)) || '');
      const cpOwner = cpAcc && (mAcc.has(cpAcc) ? 'Martin' : sAcc.has(cpAcc) ? 'Šárka' : null);
      const bilance = !!cpOwner;
      // Vydaje jsou spolecne → u bezne transakce 'Oba' (do bilance prispiva
      // nulou). Konkretni clovek se doplni jen u prevodu mezi Martinem
      // a Sarkou: u prijmu poslal majitel protiuctu, u vydaje ten druhy.
      const other = cpOwner === 'Martin' ? 'Šárka' : 'Martin';
      const rowOsoba = bilance ? (txTyp === 'Příjem' ? cpOwner : other) : 'Oba';

      transactions.push({
        datum:       mbankDateToIso(dateStr),
        popis,
        castka:      Math.abs(amt),
        typ:         txTyp,
        kategorie:   guessCategory(popis, protistrana, txTyp),
        ucet:        'Společný účet',
        metoda:      metoda || 'Převod',
        protistrana,
        poznamka,
        osoba:       rowOsoba,
        bilance,
        _cpAcc:      cpAcc,
      });
    } else {
      i++;
    }
  }

  // Duplicity se párují 1 : 1 proti už uloženým transakcím (mbank-core.js).
  const dups = matchDuplicates(transactions, state.txs);
  transactions.forEach((t, k) => { t._dupTx = dups[k]; });
  return transactions;
}

function splitDesc(mainDesc, cont) {
  // PLATBA KARTOU — two possible formats:
  // Monthly:       cont[0]="DATUM PROVEDENÍ TRANSAKCE: YYYY-MM-DD"
  //                cont[1]="Merchant CZ -xxx,xx CZK -xxx CZK4461 XXXX XXXX 7755"
  // Custom period: cont[0]="Merchant Name DATUM PROVEDENÍ TRANSAKCE:"
  //                cont[1]="YYYY-MM-DD"
  if (mainDesc.toUpperCase().startsWith('PLATBA KARTOU')) {
    let raw = '';
    if (cont[0] && /^DATUM PROVEDENÍ/i.test(cont[0])) {
      // Monthly format — merchant in cont[1]
      raw = cont[1] || '';
    } else {
      // Custom period format — merchant in cont[0], strip trailing "DATUM PROVEDENÍ..."
      raw = (cont[0] || '').replace(/\s*DATUM PROVEDENÍ.*$/i, '').trim();
    }
    // Strip country code + amount suffix (monthly format): " CZ -1 234,56 CZK ..."
    const merchant = raw.replace(/\s+[A-Z]{2}\s+-[\d\s,]+CZK.*$/i, '').trim();
    return { popis: merchant || 'Platba kartou', protistrana: merchant, metoda: 'Karta' };
  }

  const known = [
    'PŘÍCHOZÍ OKAMŽITÁ PLATBA', 'PŘÍCHOZÍ PLATBA Z MBANK',
    'PŘÍCHOZÍ PLATBA', 'ODCHOZÍ PLATBA', 'KARETNÍ TRANSAKCE', 'INKASO', 'VKLAD'
  ];
  for (const k of known) {
    if (mainDesc.toUpperCase().startsWith(k)) {
      return { popis: k.charAt(0) + k.slice(1).toLowerCase(), protistrana: cont[0] || '', metoda: 'Převod' };
    }
  }
  return { popis: mainDesc, protistrana: cont[0] || '', metoda: 'Převod' };
}

function mbankDateToIso(czDate) {
  const [d, m, y] = czDate.split('.');
  return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;
}

/* ── PREVIEW TABLE ── */
function showMbankPreview(rows, fname) {
  const results = document.getElementById('mbankResults');
  results.style.display = 'block';

  const cats     = [...CATEGORIES, 'Příjem'];
  const dupCount = rows.filter(r => r._dupTx).length;
  const dupNote  = dupCount
    ? `<div style="color:var(--amber-text);background:var(--amber-bg);padding:8px 12px;border-radius:var(--rsm);font-size:12px;margin-bottom:10px">⚠ ${dupCount} ${dupCount === 1 ? 'transakce vypadá jako duplicitní' : 'transakcí vypadá jako duplicitních'} — odznačeny. Klikni na <strong>!</strong> pro náhled existující transakce.</div>`
    : '';

  const trs = rows.map((r, i) => {
    const dup = r._dupTx;
    const dupBtn = dup
      ? `<button onclick="toggleMbankDupDetail(${i})" title="Zobrazit existující transakci" style="display:block;margin:3px auto 0;background:var(--amber-bg);color:var(--amber-text);border:1.5px solid var(--amber-text);border-radius:50%;width:20px;height:20px;font-size:11px;font-weight:700;cursor:pointer;padding:0;line-height:1.6">!</button>`
      : '';

    let dupDetailRow = '';
    if (dup) {
      const p = (dup.datum || '').split('/');
      const dispDate = p.length === 3
        ? `${p[2]}-${String(p[0]).padStart(2,'0')}-${String(p[1]).padStart(2,'0')}`
        : dup.datum;
      const info = escHtml([dispDate, dup.popis, dup.protistrana, `${dup.castka} Kč`, dup.ucet, dup.kategorie].filter(Boolean).join(' · '));
      // openEdit bere INDEX transakce (dřív se sem posílalo id → TypeError).
      const openBtn = state.txs.indexOf(dup) >= 0
        ? `<button onclick="openEdit(${state.txs.indexOf(dup)})" style="margin-left:10px;font-size:11px;padding:2px 8px;cursor:pointer;background:var(--amber-text);color:#fff;border:none;border-radius:4px;white-space:nowrap">Otevřít →</button>`
        : '';
      dupDetailRow = `<tr id="mbdup-${i}" style="display:none"><td></td><td colspan="5" style="background:var(--amber-bg);padding:6px 12px;font-size:12px;color:var(--text1);border-bottom:1px solid var(--border)"><span style="color:var(--amber-text);font-weight:600">Existující:</span> ${info}${openBtn}</td></tr>`;
    }

    return `<tr style="${dup ? 'opacity:.55' : ''}">
    <td style="text-align:center;vertical-align:top;padding-top:8px">
      <input type="checkbox" id="mbc-${i}" ${dup ? '' : 'checked'}>
      ${dupBtn}
    </td>
    <td><input id="mbd-${i}" type="date" value="${r.datum}" style="min-width:130px"/></td>
    <td>
      <input id="mbs-${i}" type="text" value="${escHtml(r.popis)}" style="min-width:150px;margin-bottom:4px"/>
      <input id="mbi-${i}" type="text" value="${escHtml(r.protistrana)}" placeholder="Protistrana" style="min-width:150px"/>
    </td>
    <td>
      <select id="mbt-${i}" class="sel" style="font-size:11px;padding:3px 6px;margin-bottom:4px">
        <option ${r.typ==='Výdaj'?'selected':''}>Výdaj</option>
        <option ${r.typ==='Příjem'?'selected':''}>Příjem</option>
      </select>
      <select id="mbk-${i}" class="sel" style="font-size:11px;padding:3px 6px">
        ${cats.map(c => `<option ${c===r.kategorie?'selected':''}>${escHtml(c)}</option>`).join('')}
      </select>
    </td>
    <td style="text-align:center">
      <input type="checkbox" id="mbb-${i}" ${r.bilance ? 'checked' : ''} title="Počítat do bilance Martin ↔ Šárka"/>
      ${r._cpAcc ? `<div style="font-size:10px;color:var(--text3);margin-top:2px;white-space:nowrap">${escHtml(r._cpAcc)}</div>` : ''}
    </td>
    <td><input id="mbm-${i}" type="number" min="0" step="0.01" value="${r.castka}" style="min-width:90px"/></td>
  </tr>${dupDetailRow}`;
  }).join('');

  results.innerHTML = `<div class="card" style="padding:0">
    <div style="padding:12px 16px;border-bottom:1px solid var(--border)">
      <div style="font-size:14px;font-weight:700;margin-bottom:6px">Nalezeno ${rows.length} transakcí — ${escHtml(fname)}</div>
      ${dupNote}
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btnp" onclick="confirmMbankImport()">Uložit zaškrtnuté</button>
        <button class="btn" onclick="document.getElementById('mbankResults').style.display='none'">Zrušit</button>
      </div>
    </div>
    <div class="tw"><table>
      <thead><tr><th style="width:36px">✓</th><th>Datum</th><th>Popis / protistrana</th><th>Typ / kategorie</th><th style="width:44px" title="Počítat do bilance Martin ↔ Šárka">⇄</th><th>Částka</th></tr></thead>
      <tbody>${trs}</tbody>
    </table></div>
  </div>`;

  state._mbankRows = rows;
}

export function toggleMbankDupDetail(i) {
  const el = document.getElementById('mbdup-' + i);
  if (el) el.style.display = el.style.display === 'none' ? 'table-row' : 'none';
}

/* ── CONFIRM & SAVE ── */
export async function confirmMbankImport() {
  // Prevent double-click: disable button immediately
  const btn = document.querySelector('#mbankResults .btnp');
  if (btn) { btn.disabled = true; btn.textContent = 'Ukládám…'; }

  const rows = state._mbankRows || [];
  const allRows = [];

  for (let i = 0; i < rows.length; i++) {
    if (!document.getElementById('mbc-'+i)?.checked) continue;
    const t = {
      ...rows[i],
      datum:       document.getElementById('mbd-'+i)?.value || rows[i].datum,
      popis:       (document.getElementById('mbs-'+i)?.value || rows[i].popis).trim(),
      protistrana: (document.getElementById('mbi-'+i)?.value || rows[i].protistrana || '').trim(),
      typ:         document.getElementById('mbt-'+i)?.value || rows[i].typ,
      kategorie:   document.getElementById('mbk-'+i)?.value || rows[i].kategorie,
      bilance:     !!document.getElementById('mbb-'+i)?.checked,
      castka:      Math.abs(parseFloat(document.getElementById('mbm-'+i)?.value || rows[i].castka) || 0),
    };
    if (!t.datum || !t.popis || !t.castka) continue;
    allRows.push(mbankSheetRow(t));
  }

  // Zápis MUSÍ projít dřív, než se výpis odbaví — dřív se chyba spolkla,
  // appka hlásila „importováno" a výpis zmizel z fronty i bez transakcí.
  if (allRows.length) {
    try { await postJson({ sheet: 'Transakce', values: allRows }); }
    catch (e) { toast('Import se nepodařilo uložit: ' + e.message + ' — zkus to znovu', 'err'); return; }
  }
  allRows.forEach(row => state.txs.push(parseRow(row)));

  document.getElementById('mbankResults').style.display = 'none';
  state._mbankRows = null;
  boot();
  toast(`${allRows.length} transakcí importováno z mBank`, 'ok');

  // Mark notification as imported
  const fname = state._mbankImportFile;
  if (fname) {
    try { await postJson({ action: 'markMbankImported', filename: fname }); } catch(e) {}
    state._mbankImportFile = null;
    // Znovu načíst frontu — když čeká další měsíc, banner rovnou nabídne jeho.
    await loadMbankNotification();
  }
}

/* ── NOTIFICATIONS (semi-automation) ──
   Nabízí VŽDY nejnovější nevyřízený výpis. Pořadí se určuje podle období
   z názvu souboru ("…_za_2026-07.pdf"), ne podle pořadí řádků v sheetu —
   trigger totiž může výpisy zachytit v jiném pořadí, než v jakém přišly,
   a pak by banner nabízel starý měsíc, i když už je k dispozici novější.
   Seznam zůstává krátký sám od sebe: vyřízené výpisy mají status
   'imported' a mizí z něj. */
const MONTHS_CZ = ['', 'leden', 'únor', 'březen', 'duben', 'květen', 'červen',
  'červenec', 'srpen', 'září', 'říjen', 'listopad', 'prosinec'];

// "mKonto_nr_2607_za_2026-07.pdf" → { key: 202607, label: 'červenec 2026' }
function statementPeriod(filename) {
  const m = String(filename).match(/(\d{4})-(\d{2})/);
  if (!m) return { key: 0, label: '' };
  return { key: +m[1] * 100 + +m[2], label: `${MONTHS_CZ[+m[2]] || m[2]} ${m[1]}` };
}
// Název účtu z názvu souboru ("mKonto_nr_2607_za_2026-07.pdf" → "mKonto") —
// za jeden měsíc chodí víc příloh (běžný + spořicí účet), takže samotné
// období by je v nabídce nerozlišilo.
function statementAccount(filename) {
  return String(filename).replace(/\.pdf$/i, '').split(/_nr_|_za_/)[0].replace(/_/g, ' ').trim();
}
// Nové řádky mají rovnou fileId; starší (před opravou sdílení) celou Drive URL.
function refToFileId(ref) {
  return /^[A-Za-z0-9_-]{20,}$/.test(ref) ? ref
    : (String(ref || '').match(/\/d\/([A-Za-z0-9_-]+)/) || [])[1] || '';
}

export async function loadMbankNotification(pre) {
  try {
    const d = pre || await fetchSheet(GAS_URL + '?sheet=MbankImport');
    const rows = (d.values || []).slice(1).filter(r => r[4] === 'new');
    state._mbankPending = rows.map(r => {
      const p = statementPeriod(r[1]);
      return { filename: r[1], fileId: refToFileId(r[2]), label: p.label, key: p.key, acct: statementAccount(r[1]) };
    }).sort((a, b) => (b.key - a.key)
      // Stejné období: hlavní účet (mKonto) má přednost před spořicím
      || (/^mKonto/i.test(b.filename) ? 1 : 0) - (/^mKonto/i.test(a.filename) ? 1 : 0));
    if (state._mbankPending.length) showMbankBanner(0);
    else hideMbankBanner();
  } catch(e) {}
}

// Přepnutí na jiný čekající výpis v rozbalovátku
export function mbankPickPending(idx) { showMbankBanner(Number(idx)); }

function showMbankBanner(idx) {
  const banner = document.getElementById('mbankBanner');
  const list = state._mbankPending || [];
  const cur = list[idx];
  if (!banner || !cur) return;
  state._mbankImportFile = cur.filename;
  state._mbankPendingIdx = idx;
  // Rozbalovátko jen když je co vybírat; omezené na 12 nejnovějších, aby se
  // z něj ani po letech nestal nekonečný seznam.
  const picker = list.length > 1
    ? `<select class="sel" style="font-size:11px;padding:3px 6px" onchange="mbankPickPending(this.value)">
        ${list.slice(0, 12).map((p, i) => `<option value="${i}"${i === idx ? ' selected' : ''}>${escHtml([p.label, p.acct].filter(Boolean).join(' · ') || p.filename)}</option>`).join('')}
       </select>` : '';

  banner.style.display = 'flex';
  banner.innerHTML = `
    <div style="display:flex;align-items:center;gap:10px;flex:1;flex-wrap:wrap">
      <span style="font-size:20px">📄</span>
      <div>
        <div style="font-size:13px;font-weight:600">Výpis z mBank k importu${cur.label ? ' — ' + escHtml(cur.label) : ''}${cur.acct ? ` (${escHtml(cur.acct)})` : ''}</div>
        <div style="font-size:11px;color:var(--text2)">${escHtml(cur.filename)}${list.length > 1 ? ` · čeká ${list.length}` : ''}</div>
      </div>
    </div>
    <div style="display:flex;gap:8px;flex-shrink:0;align-items:center;flex-wrap:wrap">
      ${picker}
      ${cur.fileId
        ? `<button class="btnp btnsm" onclick="importMbankFromDrive(${jsArg(cur.fileId)},${jsArg(cur.filename)})">Načíst a zobrazit návrh →</button>`
        : `<button class="btnp btnsm" onclick="openMbankImport()">Importovat →</button>`}
      <button class="btn btnsm" onclick="mbankMarkDone(${jsArg(cur.filename)})" title="Skrýt natrvalo — už nebude nabízeno">✓ Už mám</button>
      <button class="btn btnsm" onclick="hideMbankBanner()" title="Skrýt jen teď">✕</button>
    </div>`;
}

// Označí výpis za vyřízený v sheetu → z nabídky zmizí natrvalo (jinak se
// stejný měsíc připomíná po každém načtení appky).
export async function mbankMarkDone(filename) {
  try {
    await postJson({ action: 'markMbankImported', filename });
  } catch(e) {}
  await loadMbankNotification();
}

// Ruční kontrola pošty — nečeká na měsíční trigger v GAS.
export async function mbankCheckMail() {
  toast('Kontroluji poštu…');
  try {
    const d = await postJson({ action: 'checkMbankEmail' });
    await loadMbankNotification();
    const n = (state._mbankPending || []).length;
    toast(d.added ? `Nalezeno ${d.added} nových výpisů · čeká ${n}` : (n ? `Nic nového · čeká ${n}` : 'Žádné nové výpisy'), 'ok');
  } catch(e) { toast('Kontrola pošty selhala: ' + e.message, 'err'); }
}

/* ── IMPORT Z DRIVE (přes GAS, žádný CORS ani ruční stahování) ──
   GAS vrátí PDF jako base64 → pdf.js ho rozparsuje se zapamatovaným heslem
   → rovnou se zobrazí náhled navržených transakcí. */
export async function importMbankFromDrive(fileId, filename) {
  openMbankImport();
  const status = document.getElementById('mbankStatus');
  status.style.display = 'block';
  status.innerHTML = `<div class="card" style="text-align:center;padding:20px;color:var(--text2)">Stahuji výpis z Disku…</div>`;
  try {
    const d = await postJson({ action: 'getDriveFile', fileId });
    const bin = Uint8Array.from(atob(d.data), c => c.charCodeAt(0));
    state._mbankImportFile = filename;
    await procMbankFile(bin.buffer, d.name || filename);
  } catch (e) {
    status.innerHTML = `<div class="card" style="border-color:var(--red);padding:16px">
      <p style="color:var(--red);font-weight:600">Chyba stažení: ${e.message}</p>
      <p style="color:var(--text2);font-size:12px;margin-top:6px">Zkus výpis nahrát ručně přetažením do okna výše.</p></div>`;
  }
}

/* ── AUTOMATICKÝ IMPORT PŘI OTEVŘENÍ APPKY ──
   Noční skript zachytí výpis z pošty; tady se při otevření appky sám
   naimportuje — jen výpis z běžného účtu (mKonto), jen se zapamatovaným
   heslem a bez transakcí, které už v appce jsou (duplicity se přeskočí).
   Výpis si zařízení nejdřív zamluví na serveru, ať ho dvě otevřená
   zařízení nenaimportují obě. Když cokoli selže, výpis se vrátí do fronty
   a zůstane v banneru k ručnímu importu. */
export async function autoImportMbank() {
  if (state._mbankAutoRunning || !localStorage.getItem(MBANK_PWD_KEY)) return;
  const todo = (state._mbankPending || []).filter(p => p.fileId && /^mKonto/i.test(p.filename))
    .sort((a, b) => a.key - b.key);   // od nejstaršího měsíce
  if (!todo.length) return;
  state._mbankAutoRunning = true;
  const done = [], failed = [];
  try {
    for (const p of todo) {
      let claim = null;
      try { claim = await postJson({ action: 'claimMbankImport', filename: p.filename }); } catch (e) { claim = null; }
      if (!claim || !claim.ok) continue;
      try {
        const d = await postJson({ action: 'getDriveFile', fileId: p.fileId }, { tries: 2 });
        const bytes = Uint8Array.from(atob(d.data), c => c.charCodeAt(0));
        const rows = parseMbankItems(await readMbankPdf(bytes.buffer, false));
        if (!rows.length) throw new Error('ve výpisu nejsou žádné transakce');
        const fresh = rows.filter(r => !r._dupTx);
        const sheetRows = fresh.map(mbankSheetRow);
        if (sheetRows.length) await postJson({ sheet: 'Transakce', values: sheetRows });
        sheetRows.forEach(row => state.txs.push(parseRow(row)));
        await postJson({ action: 'markMbankImported', filename: p.filename });
        done.push({ label: p.label || p.filename, n: sheetRows.length, dup: rows.length - fresh.length });
      } catch (e) {
        failed.push(`${p.label || p.filename}: ${e.message}`);
        try { await postJson({ action: 'releaseMbankImport', filename: p.filename }); } catch (e2) {}
      }
    }
  } finally { state._mbankAutoRunning = false; }
  if (done.length) boot();
  await loadMbankNotification();
  showAutoResult(done, failed);
}

function showAutoResult(done, failed) {
  const el = document.getElementById('mbankAuto');
  if (!el || (!done.length && !failed.length)) return;
  const lines = done.map(x => `<div>✅ <strong>${escHtml(x.label)}</strong>: naimportováno ${x.n} ${x.n === 1 ? 'transakce' : x.n < 5 ? 'transakce' : 'transakcí'}${x.dup ? ` · ${x.dup} už v appce bylo, přeskočeno` : ''}</div>`)
    .concat(failed.map(f => `<div>⚠ ${escHtml(f)} — výpis zůstal v banneru k ručnímu importu</div>`)).join('');
  el.innerHTML = `<div style="flex:1;font-size:13px;line-height:1.6"><div style="font-weight:700;margin-bottom:2px">Výpis z mBank — automatický import</div>${lines}</div>
    <div style="display:flex;gap:8px;flex-shrink:0;align-items:center">
      ${done.some(x => x.n) ? `<button class="btnp btnsm" onclick="nav('transactions');document.getElementById('mbankAuto').style.display='none'">Zkontrolovat transakce</button>` : ''}
      <button class="btn btnsm" onclick="document.getElementById('mbankAuto').style.display='none'">✕</button>
    </div>`;
  el.style.display = 'flex';
}

export function hideMbankBanner() {
  const b = document.getElementById('mbankBanner');
  if (b) b.style.display = 'none';
}
