// Plik XML dewelopera (format harwestera dane.gov.pl): wybór zbioru, dat i adresów.
import { describe, expect, it } from 'vitest';
import { fallbackUrls, xmlResources } from '../src/xml-source.ts';

const res = (date: string, url: string, status = 'published') => `
      <resource status="${status}"><extIdent>x_${date}</extIdent><url>${url}</url>
        <title><polish>Ceny ${date}</polish></title><dataDate>${date}</dataDate></resource>`;
const ds = (title: string, resources: string) => `
  <dataset status="published" xmlns=""><extIdent>0x1</extIdent><title><polish>${title}</polish><english>x</english></title>
    <resources>${resources}</resources></dataset>`;
const xml = (...datasets: string[]) => `<?xml version="1.0" encoding="utf-8"?>
<datasets xmlns="urn:otwarte-dane:harvester:1.13">${datasets.join('')}</datasets>`;

describe('xmlResources', () => {
  it('jeden zbiór w pliku: wszystkie opublikowane cenniki od najstarszego', () => {
    const x = xml(ds('Ceny ofertowe mieszkań dewelopera A w 2026 r.', res('2026-11-02', 'https://a.pl/2.xlsx') + res('2026-11-01', 'https://a.pl/1.xlsx') + res('2026-11-03', 'https://a.pl/3.xlsx', 'draft')));
    expect(xmlResources(x, 'cokolwiek', '2026-11-05')).toEqual([{ date: '2026-11-01', url: 'https://a.pl/1.xlsx' }, { date: '2026-11-02', url: 'https://a.pl/2.xlsx' }]);
  });
  it('kilka zbiorów w pliku: wybiera po tytule', () => {
    const x = xml(ds('Ceny ofertowe mieszkań dewelopera A Sp. z o.o.', res('2026-11-01', 'https://a.pl/a.csv')),
      ds('Ceny ofertowe mieszkań dewelopera B Sp. z o.o.', res('2026-11-02', 'https://a.pl/b.csv')));
    expect(xmlResources(x, 'Ceny ofertowe mieszkań dewelopera B Sp. z o.o.', '2026-11-05').map((r) => r.url)).toEqual(['https://a.pl/b.csv']);
    expect(xmlResources(x, 'Ceny ofertowe mieszkań dewelopera C', '2026-11-05')).toEqual([]);
  });
  it('stały adres nadpisywany codziennie: tylko z najnowszą datą; bez dat z przyszłości', () => {
    const x = xml(ds('A', res('2026-11-01', 'https://a.pl/ceny.csv') + res('2026-11-04', 'https://a.pl/ceny.csv') + res('2029-01-01', 'https://a.pl/x.csv')));
    expect(xmlResources(x, 'A', '2026-11-05')).toEqual([{ date: '2026-11-04', url: 'https://a.pl/ceny.csv' }]);
  });
  it('uszkodzony plik nie wywraca importu', () => {
    expect(xmlResources('<datasets><dataset>', 'A')).toEqual([]);
    expect(xmlResources('to nie jest xml', 'A')).toEqual([]);
  });
});

describe('fallbackUrls (API niedostępne)', () => {
  const T = '2026-12-27';
  it('stały adres: dzisiejszy cennik pod tym samym adresem', () => {
    expect(fallbackUrls('https://deweloperserwer.eu/dane.gov.pl/links/Jakon6.csv', T)).toEqual([{ date: T, url: 'https://deweloperserwer.eu/dane.gov.pl/links/Jakon6.csv' }]);
  });
  it('adres z datą: dziś, potem wczoraj', () => {
    expect(fallbackUrls('https://file.atal.pl/ustawa/ATAL_Spolka_Akcyjna_2026-12-23.xlsx', T)).toEqual([
      { date: '2026-12-27', url: 'https://file.atal.pl/ustawa/ATAL_Spolka_Akcyjna_2026-12-27.xlsx' },
      { date: '2026-12-26', url: 'https://file.atal.pl/ustawa/ATAL_Spolka_Akcyjna_2026-12-26.xlsx' },
    ]);
    expect(fallbackUrls('https://noho.onebutton.pl/integrations/gov-pl/transparent-pricing/2d2b/prices/23-12-2026.csv', T)[0].url)
      .toBe('https://noho.onebutton.pl/integrations/gov-pl/transparent-pricing/2d2b/prices/27-12-2026.csv');
  });
  it('ta sama data w dwóch zapisach: podmienia obie', () => {
    expect(fallbackUrls('https://x.voxdeveloper.com/files/20261223-bcee1a15-5/Ceny-id-6-2026-12-23.csv', T)[0].url)
      .toBe('https://x.voxdeveloper.com/files/20261227-bcee1a15-5/Ceny-id-6-2026-12-27.csv');
  });
  it('plik z wczoraj: tylko dzisiejszy; pliki w dane.gov.pl pomija', () => {
    expect(fallbackUrls('https://a.pl/cennik_2026-12-26.csv', T).map((x) => x.date)).toEqual(['2026-12-27']);
    expect(fallbackUrls('https://api.dane.gov.pl/resources/70754,ceny/file', T)).toEqual([]);
    expect(fallbackUrls(null, T)).toEqual([]);
  });
});
