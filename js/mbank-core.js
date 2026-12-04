// Čistá logika importu z mBank (bez DOM a pdf.js) — testovaná přes npm test.
import { newId } from './tx-core.js';

const MN = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Transakce z výpisu ({ datum 'YYYY-MM-DD', popis, protistrana, castka, typ,
// kategorie, osoba, metoda, bilance, ucet, poznamka }) → řádek listu Transakce.
// Pořadí musí odpovídat mapě C v config.js (index 19 = bilance).
export function mbankSheetRow(t) {
  const [y, m, d] = t.datum.split('-');
  const castka = Math.abs(t.castka);
  const sign = t.typ === 'Příjem' ? castka : -castka;
  return [`${parseInt(m)}/${parseInt(d)}/${y}`, t.popis, castka, 'CZK', t.ucet || 'Společný účet', t.typ, t.kategorie,
    t.osoba || 'Oba', t.metoda || 'Převod', t.protistrana || '', t.poznamka || '', sign, `${MN[parseInt(m)]} ${y}`, y,
    newId(y, m, d, 'mb'), t.typ === 'Výdaj' ? castka : 0, t.typ === 'Příjem' ? castka : 0, sign, '',
    t.bilance === true || t.bilance === 'TRUE' ? 'TRUE' : 'FALSE'];
}

export const ACCT_RE = /(?:(\d{1,6})-)?(\d{2,10})\/(\d{4})/;

// Číslo účtu v libovolném zápisu → jednotný tvar ("000000-123/3030" = "123/3030").
export function normAccount(s) {
  const m = String(s || '').replace(/\s/g, '').match(ACCT_RE);
  if (!m) return '';
  const pre = m[1] ? String(parseInt(m[1], 10)) : '0';
  return (pre === '0' ? '' : pre + '-') + String(parseInt(m[2], 10)) + '/' + m[3];
}

// Převod na/ze spořicího účtu (nastavení „Spořicí účet") není příjem ani
// výdaj — přesun mezi vlastními účty. Dřív se vylučoval jen příchozí směr,
// takže odeslání na spoření se počítalo jako útrata.
export function isSavingsTransfer(cpAccount, savingsAccount) {
  const a = normAccount(cpAccount), b = normAccount(savingsAccount);
  return !!a && !!b && a === b;
}

// Kategorie podle popisu a protistrany. „Příjem" jen u příjmu — dřív
// pravidlo /plat/ chytalo každou „Odchozí platbu" a výdaj skončil
// v kategorii Příjem.
export function guessCategory(popis, protistrana, typ) {
  if (typ === 'Příjem') return 'Příjem';
  const text = (popis + ' ' + protistrana).toLowerCase();
  // Pes (od 10/2026): zverimexy, veterina, chovatel, krmivo. Jako první —
  // „granule" nebo „lékárna" pro psa nesmí spadnout do Jídla/Zdraví.
  if (/zv[eě]rokruh|yogi|super ?zoo|\bzoo\b|pet ?center|\bvet\b|veterin|vetapso|chovatel|woofit|granul|krmiv|pro psa|psí /.test(text)) return 'Pejsek';
  // Benzínky před Jídlem — „Globus čerpací stanice" není nákup jídla.
  if (/\bmol\b|\bomv\b|orlen|benzina|euro ?oil|tank ?ono|robin ?oil|shell|\bavia\b|čerpací|cerpaci|benzín/.test(text)) return 'Doprava';
  // Zdraví před Bydlením/Zábavou („nemocnice" v názvu restaurace apod. je vzácné).
  if (/lékárna|lekarn|doktor|nemocnice|pojišt|zdraví|ockovaci|očkovací/.test(text)) return 'Zdraví';
  // Bydlení před Jídlem: „tescoma" jinak padala na „tesco".
  if (/nájem|nájemné|hypotéka|elektřina|plyn|voda|internet|ikea|obi|hornbach|sconto|action b|jysk|pepco|\btedi\b|m[oö]e?belix|xxx ?lutz|bonami|svet-svitidel|tescoma|datart|westwing|siko|bauhaus/.test(text)) return 'Bydlení';
  if (/albert|billa|lidl|kaufland|tesco|penny|globus|rohlík|košík|potraviny|rossmann|dm drogerie|nesnezeno|nesnězeno/.test(text)) return 'Jídlo';
  if (/shell|benzín|čerpací|parkovi|parking|autopark|dpp|pid|lítačka|vlak|bus/.test(text)) return 'Doprava';
  // Zábava = jídlo venku, sport, vstupenky
  if (/kino|cinema|spotify|netflix|steam|xbox|restaura|hospoda|kavárna|pho |sushi|pizz|kfc|mcdonald|burger|kebab|doner|bageterie|asia box|\bcosta\b|qerko|padel|tennis|tenis|florbal|ticketportal|nfctron|getyourguide/.test(text)) return 'Zábava';
  if (/trading 212|degiro|fond|etf|akcie|investic/.test(text)) return 'Investice';
  return 'Ostatní';
}

// 'YYYY-MM-DD' i 'M/D/YYYY' (formát listu Transakce) → číslo dne (UTC, bez DST).
function dayNum(s) {
  const t = String(s || '');
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]) / 864e5;
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return Date.UTC(+m[3], +m[1] - 1, +m[2]) / 864e5;
  return NaN;
}

/* Duplicity řádků výpisu proti už uloženým transakcím.
   Párování 1 : 1 — každá uložená transakce „zablokuje" nejvýš jeden řádek
   výpisu (dřív dvě stejné kávy proti jedné ručně zadané obě zmizely).
   Shoda = stejný typ, ±2 dny, částka ±2 % (ruční zápis bývá zaokrouhlený);
   vybírá se nejbližší kandidát. Vrací pole stejné délky jako `rows`
   (nalezená transakce nebo null). */
export function matchDuplicates(rows, existing) {
  const used = new Set();
  return rows.map(r => {
    const d = dayNum(r.datum);
    let best = null, bestScore = Infinity;
    for (const t of existing) {
      if (used.has(t) || t.typ !== r.typ) continue;
      const dd = Math.abs(dayNum(t.datum) - d);
      const da = Math.abs(t.castka - r.castka) / Math.max(r.castka, 0.01);
      if (!(dd <= 2) || da > 0.02) continue;
      const score = dd + da * 100;
      if (score < bestScore) { best = t; bestScore = score; }
    }
    if (best) used.add(best);
    return best;
  });
}
