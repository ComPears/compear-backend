const assert = require('node:assert/strict');
const { beforeEach, describe, it } = require('node:test');

const dataService = require('../dist/services/dataService');
const barcodeService = require('../dist/services/barcodeService');
const { searchProducts } = require('../dist/ai/semanticSearch');
const { clearSearchCache } = require('../dist/utils/searchCache');
const { catalog, product } = require('./fixtures/products');
const { assertHeader, request, response } = require('./helpers/http');

const originalLoadAllProducts = dataService.loadAllProducts;
const originalLoadStoreProducts = dataService.loadStoreProducts;
const originalGetProductsByBarcode = barcodeService.getProductsByBarcode;
const productsControllerPath = require.resolve('../dist/controllers/productsController');

function loadController() {
  delete require.cache[productsControllerPath];
  return require('../dist/controllers/productsController');
}

beforeEach(() => {
  clearSearchCache();
  dataService.loadAllProducts = originalLoadAllProducts;
  dataService.loadStoreProducts = originalLoadStoreProducts;
  barcodeService.getProductsByBarcode = originalGetProductsByBarcode;
});

describe('indexed product search', () => {
  it('prefers drinkable milk over short confectionery names without losing explicit intent', () => {
    for (const [query, name] of [['milk','Semi Skimmed Milk'], ['melk','Halfvolle melk'], ['milch','Frische Milch']]) {
      const products = [product({ productName: query + ' Reindeers', packageSize: '59 g', canonicalName: query + ' reindeers' }),
        product({ productName: name, packageSize: '1 l', canonicalName: name.toLowerCase() })];
      assert.equal(searchProducts(query, 1, products)[0].productName, name);
      assert.equal(searchProducts(query + ' reindeers', 1, products)[0], products[0]);
    }
  });
  it('ranks exact phrases first, price-sorts ties, and honors filters', () => {
    const source = [
      product({ id: 'expensive', productName: 'Halfvolle melk', effectivePrice: 2.2 }),
      product({ id: 'cheap', productName: 'Halfvolle melk', effectivePrice: 1.1 }),
      product({ id: 'brand', canonicalName: 'yoghurt', productName: 'Yoghurt', brand: 'Halfvolle Melk', effectivePrice: 0.8 }),
      product({ id: 'other-store', productName: 'Halfvolle melk', store: 'Jumbo', effectivePrice: 0.9 }),
    ];

    assert.deepEqual(
      searchProducts('halfvolle melk', 10, source).map((item) => item.id),
      ['other-store', 'cheap', 'expensive', 'brand']
    );
    assert.deepEqual(
      searchProducts('melk', 10, source, (item) => item.store === 'Albert Heijn').map(
        (item) => item.id
      ),
      ['cheap', 'expensive', 'brand']
    );
  });

  it('ranks whole-word product matches above substring-only brand matches', () => {
    const source = [
      product({ id: 'brand-prefix', canonicalName: 'melkan yoghurt', productName: 'Melkan yoghurt', brand: 'Melkan', effectivePrice: 0.45 }),
      product({ id: 'actual-milk', canonicalName: 'verse melk halfvol', productName: 'Verse melk halfvol', brand: 'Huismerk', effectivePrice: 1.2 }),
      product({ id: 'milkshake', canonicalName: 'melkunie milkshake', productName: 'Melkunie milkshake', brand: 'Melkunie', effectivePrice: 0.8 }),
    ];

    assert.deepEqual(searchProducts('melk', 10, source).map((item) => item.id), [
      'actual-milk',
      'milkshake',
      'brand-prefix',
    ]);
  });

  it('ranks a generic UK grocery above products that only use the term as a flavour', () => {
    const source = [
      product({ id: 'sweets', canonicalName: 'milk bottles sweets', productName: 'Milk Bottles Sweets', category: 'Snacks', effectivePrice: 0.49 }),
      product({ id: 'chocolate', canonicalName: 'milk chocolate', productName: 'Milk Chocolate', category: 'Snacks', effectivePrice: 0.59 }),
      product({ id: 'dairy', canonicalName: 'milk semi skimmed uht', productName: 'Semi Skimmed UHT Milk', category: 'Dairy & Eggs', effectivePrice: 0.65 }),
    ];

    assert.deepEqual(searchProducts('milk', 10, source).map((item) => item.id), [
      'dairy',
      'chocolate',
      'sweets',
    ]);
  });

  it('reuses the index while returning a caller-limited result page', () => {
    const source = catalog(20);
    assert.equal(searchProducts('melk', 3, source).length, 3);
    assert.deepEqual(
      searchProducts('melk', 3, source).map((item) => item.id),
      ['ah-1', 'ah-2', 'ah-3']
    );
  });
  it('keeps explicit ice lolly intent while demoting accessories for generic milk', () => {
    const source = ['Milk Lollies Ice Creams', 'Milk & Honey Shower Cream', 'Fresh Skimmed Milk'].map((name) => product({ id: name, productName: name, canonicalName: name.toLowerCase(), category: 'Dairy & Eggs' }));
    assert.equal(searchProducts('milk', 3, source)[0].productName, 'Fresh Skimmed Milk');
    assert.equal(searchProducts('milk lollies', 3, source)[0].productName, 'Milk Lollies Ice Creams');
  });
});

describe('products controller pagination and cache', () => {
  it('paginates stable results and returns public list summaries', () => {
    const source = catalog(8);
    dataService.loadAllProducts = () => source;
    const { listProducts } = loadController();
    const res = response();

    listProducts(request({ query: { country: 'nl', limit: '3', offset: '2' } }), res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(
      res.body.map((item) => item.id),
      ['ah-3', 'ah-4', 'ah-5']
    );
    assert.equal(res.body[0].productUrl, source[2].productUrl);
    assert.equal(res.body[0].scrapedAt, source[2].scrapedAt);
    assert.equal(res.body[0].currency, 'EUR');
    assert.equal(res.body[0].dietaryEvidence, 'name-only');
    assert.equal(res.body[0].priceScope, 'retailer');
    assertHeader(res, 'X-Total-Count', 8);
    assertHeader(res, 'X-Result-Limit', 3);
    assertHeader(res, 'X-Result-Offset', 2);
    assertHeader(res, 'X-Search-Cache', 'miss');
  });

  it('caches identical pages but isolates different offsets', () => {
    const source = catalog(7);
    let loads = 0;
    dataService.loadAllProducts = () => {
      loads += 1;
      return source;
    };
    const { listProducts } = loadController();

    const first = response();
    listProducts(request({ query: { limit: '2', offset: '0' } }), first);
    const repeated = response();
    listProducts(request({ query: { limit: '2', offset: '0' } }), repeated);
    const nextPage = response();
    listProducts(request({ query: { limit: '2', offset: '2' } }), nextPage);

    assertHeader(first, 'X-Search-Cache', 'miss');
    assertHeader(repeated, 'X-Search-Cache', 'hit');
    assertHeader(nextPage, 'X-Search-Cache', 'miss');
    assert.deepEqual(repeated.body, first.body);
    assert.deepEqual(nextPage.body.map((item) => item.id), ['ah-3', 'ah-4']);
    assert.equal(loads, 2);
  });

  it('normalizes barcodes, passes country through, and rejects malformed input', () => {
    const calls = [];
    barcodeService.getProductsByBarcode = (barcode, country) => {
      calls.push({ barcode, country });
      return [product()];
    };
    const { listProducts } = loadController();

    const valid = response();
    listProducts(
      request({ query: { barcode: '8712 3456 7890 6', country: 'nl' } }),
      valid
    );
    assert.deepEqual(calls, [{ barcode: '8712345678906', country: 'nl' }]);
    assert.equal(valid.body[0].barcode, '8712345678906');

    const invalid = response();
    listProducts(request({ query: { barcode: 'not-a-barcode' } }), invalid);
    assert.deepEqual(invalid.body, []);
    assert.equal(calls.length, 1);
  });
});
