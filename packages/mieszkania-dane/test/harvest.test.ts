// Pobieranie z API na atrapie serwera dane.gov.pl: stronicowanie zasobów
// (API odrzuca per_page > 100 kodem 422), brak ponawiania błędów 4xx,
// uzupełnianie historii mimo uszkodzonych plików, limit czasu importu.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db.ts';
import { ingestSnapshot } from '../src/ingest.ts';
import { readCsv, toRecords } from '../src/parse.ts';
import { Model } from '../src/analytics.ts';

const HEADERS = [
  'Nazwa dewelopera', 'Miejscowość lokalizacji przedsięwzięcia deweloperskiego',
  'Nr lokalu lub domu jednorodzinnego nadany przez dewelopera', 'Rodzaj nieruchomości',
  'Cena m 2 powierzchni użytkowej lokalu mieszkalnego / domu jednorodzinnego [zł]', 'Powierzchnia użytkowa',
];
const csv = (price: number) => [HEADERS.join(';'), `Atrapa Dom;Poznań;M1;lokal mieszkalny;${price};50`, `Atrapa Dom;Poznań;M2;lokal mieszkalny;${price + 500};62`].join('\n');

function days(from: string, n: number): string[] {
  const d = new Date(from + 'T00:00:00Z');
  return Array.from({ length: n }, (_, i) => new Date(d.getTime() + i * 86400000).toISOString().slice(0, 10));
}

const RESOURCES: Record<string, string[]> = {
  A: days('2026-01-01', 250), C: ['2026-09-01', '2026-10-01', '2026-10-29'],
  // D: download_url zwraca 404, działa kopia file_url. E: tylko link do serwera dewelopera.
  D: ['2026-06-01', '2026-10-29'], E: ['2026-03-01', '2026-06-01', '2026-10-29'],
  // Ten sam lokal w zbiorze rocznym 2025 (Y) i 2026 (X).
  X: days('2026-01-01', 300), Y: days('2025-09-01', 122),
  F: ['2026-10-01', '2029-08-26'], // literówka w dacie
  // G: portal przestał zakładać zasoby 26.10, plik XML dewelopera ma cenniki do 5.11.
  G: days('2026-10-01', 26),
};
const BROKEN = new Set(['C/2026-10-01']);
let apiDown = false;
const hits: string[] = [];
let server: Server;
let base = '';
let mod: typeof import('../src/harvest.ts');

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', base);
    hits.push(url.pathname + url.search);
    const json = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (apiDown && url.pathname.startsWith('/api/')) { req.socket.destroy(); return; }
    if (url.pathname === '/stale/H.csv') { res.writeHead(200, { 'content-type': 'text/csv' }); return res.end(csv(12000)); }
    const m = url.pathname.match(/^\/api\/datasets\/(\w+)\/resources$/);
    if (m) {
      const perPage = Number(url.searchParams.get('per_page') ?? 20);
      if (perPage > 100 || m[1] === 'B') return json(422, { errors: [{ detail: 'per_page' }] });
      const page = Number(url.searchParams.get('page') ?? 1);
      const all = [...(RESOURCES[m[1]] ?? [])].sort().reverse();
      const slice = all.slice((page - 1) * perPage, page * perPage);
      return json(200, {
        data: slice.map((date) => ({ id: `${m[1]}-${date}`, attributes:
          m[1] === 'D' ? { data_date: date, format: 'csv', download_url: `${base}/brak/${date}/file`, file_url: `${base}/plik/D/${date}.csv` }
          : m[1] === 'E' ? { data_date: date, format: 'csv', link: `${base.replace('127.0.0.1', 'localhost')}/plik/E/${date}.csv` }
          : { data_date: date, format: 'csv', download_url: `${base}/plik/${m[1]}/${date}.csv` } })),
        links: { next: page * perPage < all.length ? `${base}/next` : null },
        meta: { count: all.length },
      });
    }
    if (url.pathname === '/xml/G.xml') {
      const item = (d: string) => `<resource status="published"><url>${base}/plik/G/${d}.csv</url><dataDate>${d}</dataDate></resource>`;
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(`<?xml version="1.0"?><datasets xmlns="urn:otwarte-dane:harvester:1.13">`
        + `<dataset status="published"><title><polish>Ceny ofertowe mieszkań innej spółki</polish></title><resources>${item('2026-11-05')}</resources></dataset>`
        + `<dataset status="published"><title><polish>Ceny ofertowe mieszkań G w 2026 r.</polish></title><resources>${days('2026-10-01', 36).map(item).join('')}</resources></dataset></datasets>`);
    }
    const f = url.pathname.match(/^\/plik\/(\w+)\/([\d-]+)\.csv$/);
    if (f && !BROKEN.has(`${f[1]}/${f[2]}`)) {
      res.writeHead(200, { 'content-type': 'text/csv' });
      return res.end(csv(10000 + Number(f[2].slice(5, 7)) * 100));
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.DANE_API = `${base}/api`;
  process.env.PRESENCE_GAP_DAYS = '35';
  mod = await import('../src/harvest.ts');
});
afterAll(() => server.close());

const datasets = [{ id: 'A', title: 'Ceny ofertowe mieszkań dewelopera Atrapa Dom w 2026 r.' }, { id: 'B', title: 'Ceny ofertowe mieszkań B' }, { id: 'C', title: 'Ceny ofertowe mieszkań C' }];

describe('zasoby zbioru', () => {
  it('pobiera wszystkie strony po 100', async () => {
    const all = await mod.listAllResources('A');
    expect(all).toHaveLength(250);
    expect(all[0].date).toBe('2026-09-07');
    expect(hits.filter((h) => h.startsWith('/api/datasets/A/')).length).toBe(3);
  });
  it('nie prosi o więcej niż 100 na stronę', async () => {
    const [r] = await mod.listResources('A', 500);
    expect(r.date).toBe('2026-09-07');
  });
  it('nie ponawia błędu 422', async () => {
    const before = hits.length;
    await expect(mod.listAllResources('B')).rejects.toThrow(/HTTP 422/);
    expect(hits.length - before).toBe(1);
  });
});

describe('uzupełnianie historii', () => {
  it('wczytuje cennik co 28 dni i najnowszy, mimo uszkodzonego pliku', async () => {
    const db = openDb(':memory:');
    const res = await mod.backfill(db, { datasets, concurrency: 3 });
    const a = res.summaries.filter((s) => s.datasetId === 'A');
    expect(a.length).toBeGreaterThanOrEqual(9);
    expect(a.at(-1)?.date).toBe('2026-09-07');
    expect(a.every((s) => s.status === 'ok')).toBe(true);
    expect(res.errors.map((e) => e.datasetId)).toEqual(['B']);
    expect(res.fileErrors).toHaveLength(1);
    expect(res.fileErrors[0].error).toMatch(/2026-10-01: HTTP 404/);
    expect(res.remaining).toBe(1);
    expect(res.timedOut).toBe(false);
    const done = (db.prepare('SELECT dataset_id FROM backfill_done ORDER BY 1').all() as { dataset_id: string }[]).map((r) => r.dataset_id);
    expect(done).toEqual(['A', 'C']);

    // Drugie uruchomienie: wczytane zbiory pomija, do błędnego wraca.
    const again = await mod.backfill(db, { datasets, concurrency: 3 });
    expect(again.todo).toBe(1);
    expect(again.summaries).toHaveLength(0);
  });

  it('po limicie czasu nie zaczyna nowych zbiorów', async () => {
    const db = openDb(':memory:');
    const res = await mod.backfill(db, { datasets, minutes: 0 });
    expect(res.timedOut).toBe(true);
    expect(res.remaining).toBe(3);
  });
});

describe('codzienny import', () => {
  it('bierze tylko nowszy cennik', async () => {
    // Stała data: zbiory bez nowego cennika od 45 dni są sprawdzane raz w tygodniu.
    vi.setSystemTime(new Date('2026-09-09T12:00:00Z'));
    const db = openDb(':memory:');
    await mod.backfill(db, { datasets: [datasets[0]] });
    RESOURCES.A.push('2026-09-08');
    const res = await mod.harvest(db, { datasets: [datasets[0]] });
    expect(res.summaries.map((s) => s.date)).toEqual(['2026-09-08']);
    const again = await mod.harvest(db, { datasets: [datasets[0]] });
    expect(again.summaries).toHaveLength(0);
    RESOURCES.A.pop();
    vi.useRealTimers();
  });
  it('limit czasu pomija resztę zbiorów', async () => {
    const res = await mod.harvest(openDb(':memory:'), { datasets, minutes: 0 });
    expect(res.skippedForTime).toBe(3);
  });
});

describe('zbiory uśpione', () => {
  it('zbiór bez nowego cennika od ponad 45 dni sprawdza raz w tygodniu', async () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO datasets(id, last_snapshot) VALUES ('C', '2026-01-10')").run();
    const runs = [];
    for (let d = 0; d < 7; d++) {
      const day = new Date(Date.UTC(2026, 9, 26 + d, 12));
      vi.setSystemTime(day);
      runs.push((await mod.harvest(db, { datasets: [datasets[2]] })).skippedDormant);
      db.prepare("UPDATE datasets SET last_snapshot = '2026-01-10' WHERE id = 'C'").run();
    }
    vi.useRealTimers();
    expect(runs.filter((n) => n === 0)).toHaveLength(1);
  });
});

describe('adresy plików', () => {
  it('przy 404 bierze kopię file_url', async () => {
    const db = openDb(':memory:');
    const res = await mod.backfill(db, { datasets: [{ id: 'D', title: 'Ceny ofertowe D' }] });
    expect(res.fileErrors).toHaveLength(0);
    expect(res.summaries.map((s) => s.date)).toEqual(['2026-06-01', '2026-10-29']);
  });
  it('do historii nie bierze linków do serwera dewelopera, tylko najnowszy cennik', async () => {
    const db = openDb(':memory:');
    const res = await mod.backfill(db, { datasets: [{ id: 'E', title: 'Ceny ofertowe E' }] });
    expect(res.summaries.map((s) => s.date)).toEqual(['2026-10-29']);
  });
  it('zbiera odrzucone pliki po nagłówkach', () => {
    const rep = mod.rejectedReport();
    expect(Array.isArray(rep)).toBe(true);
  });
});

describe('historia w kolejności dat', () => {
  it('lokal z dwóch zbiorów rocznych ma ciągłą obecność i ceny od najstarszej', async () => {
    const db = openDb(':memory:');
    // Celowo najpierw zbiór 2026, potem 2025.
    await mod.backfill(db, { datasets: [{ id: 'X', title: 'Ceny ofertowe mieszkań Atrapa Dom w 2026 r.' }, { id: 'Y', title: 'Ceny ofertowe mieszkań Atrapa Dom w 2025 r.' }] });
    const unit = db.prepare("SELECT id FROM units WHERE ref = 'M1'").get() as { id: number };
    const pres = db.prepare('SELECT from_date, to_date FROM presence WHERE unit_id = ? ORDER BY from_date').all(unit.id) as { from_date: string; to_date: string }[];
    expect(pres.every((p) => p.from_date <= p.to_date)).toBe(true);
    expect(pres[0].from_date < '2025-10-01').toBe(true);
    expect(pres.at(-1)?.to_date).toBe('2026-10-27');
    expect(pres).toHaveLength(1);
    const prices = db.prepare('SELECT from_date, price_m2 FROM prices WHERE unit_id = ? ORDER BY from_date').all(unit.id) as { from_date: string; price_m2: number }[];
    expect(prices[0].from_date < '2025-10-01').toBe(true);
    // Cena w atrapie zależy od miesiąca: wrzesień 2025 = 10 900, styczeń 2026 = 10 100.
    expect(prices[0].price_m2).toBe(10900);
    expect(prices.find((p) => p.from_date.startsWith('2026-01'))?.price_m2).toBe(10100);
  });
});

describe('daty z przyszłości', () => {
  it('pomija zasób z datą z przyszłości', async () => {
    const all = await mod.listAllResources('F');
    expect(all.map((r) => r.date)).toEqual(['2026-10-01']);
  });
});

describe('plik XML dewelopera', () => {
  it('gdy portal stoi, bierze najnowszy cennik z pliku XML, a lokale są w ofercie bez przerwy', async () => {
    const gap = process.env.PRESENCE_GAP_DAYS;
    process.env.PRESENCE_GAP_DAYS = '4';
    vi.setSystemTime(new Date('2026-11-05T12:00:00Z'));
    const db = openDb(':memory:');
    const g = { id: 'G', title: 'Ceny ofertowe mieszkań G w 2026 r.', source: `${base}/xml/G.xml` };
    await mod.backfill(db, { datasets: [g] });
    const res = await mod.harvest(db, { datasets: [g] });
    expect(res.summaries.map((s) => s.date)).toEqual(['2026-11-05']);
    expect(res.fromXml).toBe(1);
    expect(res.errors).toHaveLength(0);
    const unit = db.prepare("SELECT id FROM units WHERE ref = 'M1'").get() as { id: number };
    const pres = db.prepare('SELECT from_date, to_date FROM presence WHERE unit_id = ?').all(unit.id) as { from_date: string; to_date: string }[];
    // 10 dni między cennikami (26.10 → 5.11) przy progu 4 dni: obecność bez przerwy,
    // bo lokal był w poprzednim cenniku zbioru.
    expect(pres.at(-1)?.to_date).toBe('2026-11-05');
    expect((pres.at(-1)?.from_date ?? '9') < '2026-10-26').toBe(true);
    // Następnego dnia nic nowego: niczego nie pobiera drugi raz.
    const again = await mod.harvest(db, { datasets: [g] });
    expect(again.summaries).toHaveLength(0);
    process.env.PRESENCE_GAP_DAYS = gap;
    vi.useRealTimers();
  });
  it('gdy portal jest aktualny, pliku XML nie pobiera', async () => {
    vi.setSystemTime(new Date('2026-10-27T12:00:00Z'));
    const db = openDb(':memory:');
    const before = hits.filter((h) => h.startsWith('/xml/')).length;
    const g = { id: 'G', title: 'Ceny ofertowe mieszkań G w 2026 r.', source: `${base}/xml/G.xml` };
    const res = await mod.harvest(db, { datasets: [g] });
    expect(res.summaries.map((s) => s.date)).toEqual(['2026-10-26']);
    expect(hits.filter((h) => h.startsWith('/xml/')).length).toBe(before);
    vi.useRealTimers();
  });
});

describe('API dane.gov.pl niedostępne', () => {
  it('bierze cenniki od deweloperów: plik XML, stały adres, adres z dzisiejszą datą; dni awarii nie postarzają cenników', async () => {
    vi.setSystemTime(new Date('2026-11-05T12:00:00Z'));
    const gap = process.env.PRESENCE_GAP_DAYS;
    process.env.PRESENCE_GAP_DAYS = '4';
    const db = openDb(':memory:');
    const parsed = () => toRecords(readCsv(csv(11000)));
    const one = (id: string, date: string, url: string) => ingestSnapshot(db, { datasetId: id, title: `Ceny ofertowe ${id}`, date }, { ...parsed(), records: parsed().records.map((r) => ({ ...r, devName: `Dev ${id}` })) }) && db.prepare('UPDATE snapshots SET source_url = ? WHERE dataset_id = ?').run(url, id);
    one('G', '2026-10-26', `${base}/plik/G/2026-10-26.csv`);
    one('H', '2026-10-27', `${base}/stale/H.csv`);
    one('J', '2026-10-28', `${base}/plik/J/2026-10-28.csv`);
    one('K', '2026-10-28', 'https://api.dane.gov.pl/resources/1,k/file');
    apiDown = true;
    try {
      const res = await mod.harvest(db, { apiFailLimit: 1, concurrency: 1, datasets: [
        { id: 'G', title: 'Ceny ofertowe mieszkań G w 2026 r.', source: `${base}/xml/G.xml` },
        { id: 'H', title: 'Ceny ofertowe H' }, { id: 'J', title: 'Ceny ofertowe J' }, { id: 'K', title: 'Ceny ofertowe K' },
      ] });
      expect(res.apiDown).toBe(true);
      const got = new Map(res.summaries.map((s) => [s.datasetId, s.date]));
      expect(got.get('G')).toBe('2026-11-05'); // z pliku XML
      expect(got.get('H')).toBe('2026-11-05'); // stały adres
      expect(got.get('J')).toBe('2026-11-05'); // data w adresie podmieniona na dzisiejszą
      expect(got.has('K')).toBe(false);       // plik tylko w dane.gov.pl
      expect(res.noFallback).toBe(1);
      expect(res.errors).toHaveLength(0);
      // Ostatni cennik z dane.gov.pl ma datę 28.10 (K): dni od 29.10 do dziś to dni awarii.
      const outage = db.prepare("SELECT value FROM meta WHERE key = 'api_niedostepne'").get() as { value: string };
      expect(JSON.parse(outage.value)).toEqual(['2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05']);
      // K: ostatni cennik 28.10, "dziś" 5.11 to 8 dni, ale to dni awarii: wciąż w ofercie.
      const m = new Model(db);
      expect(m.asOf).toBe('2026-11-05');
      const k = m.units.find((u) => String(u.dataset) === 'K')!;
      expect(m.inOffer(k, m.asOf)).toBe(true);
    } finally {
      apiDown = false;
      process.env.PRESENCE_GAP_DAYS = gap;
      vi.useRealTimers();
    }
  });
});

describe('API działa', () => {
  it('zapisuje dzień, w którym API odpowiadało', async () => {
    vi.setSystemTime(new Date('2026-11-05T12:00:00Z'));
    const db = openDb(':memory:');
    await mod.harvest(db, { datasets: [{ id: 'C', title: 'Ceny ofertowe mieszkań C' }] });
    expect((db.prepare("SELECT value FROM meta WHERE key = 'api_ok'").get() as { value: string }).value).toBe('2026-11-05');
    vi.useRealTimers();
  });
});
