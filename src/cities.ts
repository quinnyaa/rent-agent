/**
 * Міста пошуку. Вибір — `--city <key>` або env CITY (default poprad).
 * `name` підставляється в промпти/criteria.md як {{city}} і пишеться в listings.city.
 */
export interface City {
  key: string;
  name: string;
  /** Query-рядок пошуку на reality.bazos.sk (з «?»). */
  bazosQuery: string;
  /**
   * Пошук на nehnutelnosti.sk: шлях із query, як в адресному рядку (без `page=`; `order=` не додавати — robots.txt).
   * Не задано — джерело nehnutelnosti для міста пропускається.
   */
  nehnutelnostiPath?: string;
  /**
   * Пошук на zoznamrealit.sk: параметр `q` (частини через «|», docs/source-zoznamrealit.md).
   * Не задано — джерело zoznamrealit для міста пропускається.
   */
  zoznamrealitQuery?: string;
}

export const CITIES: Record<string, City> = {
  poprad: {
    key: 'poprad',
    name: 'Poprad',
    bazosQuery: '?hledat=&hlokalita=05801&humkreis=5&cenaod=&cenado=800&order=',
    // categories: 11/12/300001 — 1/2/3-кімнатні, 16 apartmány, 17 lofty, 18 mezonety, 200000 domy (docs/source-nehnutelnosti.md)
    nehnutelnostiPath:
      '/vysledky/poprad/prenajom?categories=11&categories=12&categories=300001&categories=16&categories=17&categories=18&categories=200000&priceTo=800&priceFrom=300',
    // Локація — лише округ (Svit, Tatry теж); далекі відсіює аналіз за вимогою «до ~5 км»
    zoznamrealitQuery:
      'okres-poprad|druh-1-izbovy-byt|druh-2-izbovy-byt|druh-3-izbovy-byt|druh-rekreacny-apartman|typ-prenajom|cenaod-300|cenado-800',
  },
  kosice: {
    key: 'kosice',
    name: 'Košice',
    // Канонічна форма, як у посиланнях пагінації bazos: зайві rubriky/Submit/crp/kitx ламають сторінки 2+
    bazosQuery: '?hledat=&hlokalita=04001&humkreis=5&cenaod=400&cenado=800&order=',
  },
  presov: {
    key: 'presov',
    name: 'Prešov',
    bazosQuery: '?hledat=&hlokalita=08001&humkreis=5&cenaod=&cenado=700&order=',
    nehnutelnostiPath:
      '/vysledky/presov/prenajom?categories=11&categories=12&categories=300001&categories=16&categories=17&categories=18&categories=200000&priceTo=700&priceFrom=300',
  },
  mikulas: {
    key: 'mikulas',
    name: 'Liptovský Mikuláš',
    bazosQuery: '?hledat=&hlokalita=03101&humkreis=10&cenaod=400&cenado=700&order=',
  },
  bratislava: {
    key: 'bratislava',
    name: 'Bratislava',
    bazosQuery: '?hledat=&hlokalita=81101&humkreis=10&cenaod=450&cenado=800&order=',
  },
};

export const DEFAULT_CITY = CITIES.poprad;

/**
 * Місто з іншою верхньою межею ціни в пошуку (`cenado` на bazos і zoznamrealit, `priceTo` на nehnutelnosti); решта фільтра без змін.
 * Нижня межа, не менша за бюджет, прибирається: порожній діапазон дав би 0 оголошень і хибний алерт «пошук зламався».
 */
export function withBudget(city: City, budget: number): City {
  const keepMin = (min: string) => (Number(min) < budget ? min : '');
  let path = city.nehnutelnostiPath;
  if (path) {
    path = path
      .replace(/([?&])priceTo=\d*/, `$1priceTo=${budget}`)
      .replace(/&priceFrom=(\d*)/, (m, min: string) => (keepMin(min) ? m : ''));
    if (!/[?&]priceTo=/.test(path)) path += `${path.includes('?') ? '&' : '?'}priceTo=${budget}`;
  }
  return {
    ...city,
    bazosQuery: city.bazosQuery
      .replace(/cenado=\d*/, `cenado=${budget}`)
      .replace(/cenaod=(\d*)/, (_m, min: string) => `cenaod=${keepMin(min)}`),
    nehnutelnostiPath: path,
    zoznamrealitQuery: city.zoznamrealitQuery
      ?.replace(/\|cenado-\d+/, '')
      .replace(/\|cenaod-(\d+)/, (m, min: string) => (keepMin(min) ? m : ''))
      .concat(`|cenado-${budget}`),
  };
}

export function getCity(key: string | undefined): City {
  if (!key) return DEFAULT_CITY;
  const city = CITIES[key.toLowerCase()];
  if (!city) throw new Error(`невідоме місто «${key}»; доступні: ${Object.keys(CITIES).join(', ')}`);
  return city;
}
