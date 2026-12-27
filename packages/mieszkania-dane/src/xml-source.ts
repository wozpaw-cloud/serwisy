// Źródło XML zbioru (format harwestera dane.gov.pl, urn:otwarte-dane:harvester).
//
// Część deweloperów nie wysyła plików do dane.gov.pl, tylko wystawia plik XML
// z listą swoich cenników; portal codziennie go czyta i zakłada z niego zasoby.
// Od 27.10.2026 portal przestał zakładać nowe zasoby z tych plików, choć sam plik
// XML dewelopera ma cenniki z każdego dnia (sprawdzone na ATAL, Murapol, YIT).
// Dlatego czytamy ten sam publiczny plik XML co portal, gdy portal jest w tyle.

import { XMLParser } from 'fast-xml-parser';
import { fold } from './normalize.ts';

export interface XmlResource { date: string; url: string }

const parser = new XMLParser({
  ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, removeNSPrefix: true,
  isArray: (name) => ['dataset', 'resource'].includes(name),
});

type Node = Record<string, unknown>;
const text = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') { const o = v as Node; return text(o['#text'] ?? o.polish ?? ''); }
  return String(v).trim();
};

/**
 * Cenniki zbioru z pliku XML, od najstarszego. Plik bywa wspólny dla kilku zbiorów
 * (np. kilka spółek jednego dewelopera): wtedy zbiór wybieramy po tytule.
 * Adres użyty dla kilku dat (stały plik nadpisywany codziennie) zostaje tylko
 * z najnowszą datą: pod takim adresem jest zawsze dzisiejszy cennik.
 */
export function xmlResources(xml: string, datasetTitle: string, today = new Date().toISOString().slice(0, 10)): XmlResource[] {
  let doc: Node;
  try { doc = parser.parse(xml) as Node; } catch { return []; }
  const datasets = ((doc.datasets as Node | undefined)?.dataset as Node[] | undefined) ?? [];
  const published = datasets.filter((d) => !d['@_status'] || d['@_status'] === 'published');
  const want = fold(datasetTitle);
  const ds = published.length === 1 ? published[0] : published.find((d) => fold(text((d.title as Node | undefined)?.polish ?? d.title)) === want);
  if (!ds) return [];
  const tomorrow = new Date(Date.parse(today) + 86400000).toISOString().slice(0, 10);
  const byUrl = new Map<string, string>();
  for (const r of ((ds.resources as Node | undefined)?.resource as Node[] | undefined) ?? []) {
    if (r['@_status'] && r['@_status'] !== 'published') continue;
    const url = text(r.url);
    const date = text(r.dataDate).slice(0, 10);
    if (!/^https?:\/\//.test(url) || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date > tomorrow) continue;
    if ((byUrl.get(url) ?? '') < date) byUrl.set(url, date);
  }
  return [...byUrl].map(([url, date]) => ({ date, url })).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Adresy pliku cennika u dewelopera na dziś, gdy API dane.gov.pl nie odpowiada.
 * Bierzemy adres ostatnio wczytanego cennika zbioru: stały adres (plik nadpisywany
 * codziennie) daje dzisiejszy cennik; w adresie z datą ("…_2026-12-23.xlsx",
 * "prices/23-12-2026.csv") podmieniamy ją na dzisiejszą, a potem na wczorajszą.
 * Pliki trzymane w samym dane.gov.pl pomijamy: są tak samo niedostępne jak API.
 */
export function fallbackUrls(url: string | null | undefined, today: string): XmlResource[] {
  if (!url) return [];
  let host: string;
  try { host = new URL(url).hostname; } catch { return []; }
  if (/(^|\.)dane\.gov\.pl$/i.test(host)) return [];
  type Fmt = { re: RegExp; iso: (m: RegExpExecArray) => string; out: (d: string) => string };
  const [Y, M, D] = [(d: string) => d.slice(0, 4), (d: string) => d.slice(5, 7), (d: string) => d.slice(8, 10)];
  const fmts: Fmt[] = [
    { re: /(?<!\d)(20\d\d)-(\d\d)-(\d\d)(?!\d)/g, iso: (m) => `${m[1]}-${m[2]}-${m[3]}`, out: (d) => d },
    { re: /(?<!\d)(20\d\d)_(\d\d)_(\d\d)(?!\d)/g, iso: (m) => `${m[1]}-${m[2]}-${m[3]}`, out: (d) => `${Y(d)}_${M(d)}_${D(d)}` },
    { re: /(?<!\d)(\d\d)-(\d\d)-(20\d\d)(?!\d)/g, iso: (m) => `${m[3]}-${m[2]}-${m[1]}`, out: (d) => `${D(d)}-${M(d)}-${Y(d)}` },
    { re: /(?<!\d)(\d\d)\.(\d\d)\.(20\d\d)(?!\d)/g, iso: (m) => `${m[3]}-${m[2]}-${m[1]}`, out: (d) => `${D(d)}.${M(d)}.${Y(d)}` },
    { re: /(?<!\d)(20\d\d)(\d\d)(\d\d)(?!\d)/g, iso: (m) => `${m[1]}-${m[2]}-${m[3]}`, out: (d) => d.replaceAll('-', '') },
  ];
  const valid = (iso: string) => !Number.isNaN(Date.parse(iso + 'T00:00:00Z')) && new Date(iso + 'T00:00:00Z').toISOString().startsWith(iso);
  const hits: { start: number; end: number; iso: string; fmt: Fmt }[] = [];
  for (const f of fmts) {
    for (const m of url.matchAll(f.re)) {
      const iso = f.iso(m as RegExpExecArray);
      const start = m.index!, end = start + m[0].length;
      if (valid(iso) && !hits.some((h) => start < h.end && end > h.start)) hits.push({ start, end, iso, fmt: f });
    }
  }
  if (!hits.length) return [{ date: today, url }];
  // Data pliku: najczęstsza data w adresie; podmieniamy tylko jej wystąpienia.
  const counts = new Map<string, number>();
  for (const h of hits) counts.set(h.iso, (counts.get(h.iso) ?? 0) + 1);
  const fileDate = [...counts].sort((a, b) => b[1] - a[1])[0][0];
  const mine = hits.filter((h) => h.iso === fileDate).sort((a, b) => b.start - a.start);
  const yesterday = new Date(Date.parse(today + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
  return [today, yesterday].filter((d) => d > fileDate).map((d) => {
    let u = url;
    for (const h of mine) u = u.slice(0, h.start) + h.fmt.out(d) + u.slice(h.end);
    return { date: d, url: u };
  });
}
