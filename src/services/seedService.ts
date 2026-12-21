import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PromoType, Product, ProductCategory, ScrapedProduct } from '../types';
import { toProduct } from './promotionService';
import { legacySizeLabelForId, sanitizeProductFields, shouldRejectProductName } from '../utils/productSanitize';
import { extractBarcodeFromJumboUrl, normalizeBarcode } from '../utils/barcode';
import { saveStoreProducts } from './dataService';
import { STORE_SLUGS, StoreSlug } from '../config/stores';
import {
  CountryCode,
  DEFAULT_COUNTRY,
  catalogRelPath,
  loadWranglingConfig,
  listStoreSlugsForCountry,
} from '../config/countries';
import { logger } from '../utils/logger';
import { labelEvidenceFileName, normalizeLabelEvidence } from './labelEvidence';
import { isCatalogAvailable, parseAvailabilityManifest, saveCountryAvailability, verifyAvailableCatalog } from './catalogAvailability';

interface LegacyProduct {
  labelEvidence?: unknown;
  sourceMethod?: string;
  priceExpiresAt?: string;
  priceType?: string;
  observedAt?: string;
  scrapedAt?: string;
  productUrl?: string;
  n: string;
  o?: string;
  p: string;
  s?: string;
  l?: string;
  i?: string;
  c?: string;
  b?: string;
  cn?: string;
  ik?: string;
  bn?: string;
  wg?: number;
}

const VALID_CATEGORIES = new Set<ProductCategory>([
  'Fruits & Vegetables',
  'Dairy & Eggs',
  'Meat & Seafood',
  'Beverages',
  'Bakery',
  'Snacks',
  'Frozen Foods',
  'Pantry',
  'Personal Care',
  'Household',
  'Other',
]);

function parseCategory(value?: string): ProductCategory {
  if (value && VALID_CATEGORIES.has(value as ProductCategory)) {
    return value as ProductCategory;
  }
  return 'Other';
}

export interface SeedReport {
  unavailable?: boolean;
  store: StoreSlug;
  sourceFile: string;
  totalRows: number;
  seeded: number;
  withBarcodeInSource: number;
  seededWithBarcode: number;
  skippedInvalidPrice: number;
  skippedRejected: number;
  missingUrl: number;
  withPromo: number;
}

export function seedAllStoresFromWrangling(
  wranglingPath = getWranglingPath(),
  country: CountryCode = DEFAULT_COUNTRY
): SeedReport[] {
  const config = loadWranglingConfig(wranglingPath);
  const reports: SeedReport[] = [];
  const labelFile = path.join(wranglingPath, 'label-evidence', labelEvidenceFileName(country));
  const labelByUrl = new Map<string, unknown>();
  if (fs.existsSync(labelFile) && fs.statSync(labelFile).size <= 8_000_000) {
    try {
      const labels = JSON.parse(fs.readFileSync(labelFile, 'utf8'));
      if (Array.isArray(labels)) for (const evidence of labels.slice(0, 10000)) {
        if (evidence && typeof evidence.sourceUrl === 'string') labelByUrl.set(evidence.sourceUrl, evidence);
      }
    } catch { logger.warn('Optional label evidence could not be loaded'); }
  }
  const slugs = listStoreSlugsForCountry(config, country);
  const manifestPath = path.join(wranglingPath, 'catalog-availability.json');
  const availability = fs.existsSync(manifestPath)
    ? parseAvailabilityManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')), country, slugs)
    : null;
  // Preflight every available file before writing any store in this country.
  for (const entry of availability ?? []) {
    if (!isCatalogAvailable(entry)) continue;
    const file = path.join(wranglingPath, catalogRelPath(config, country, entry.store));
    const cfg = config.countries[country].stores[entry.store];
    verifyAvailableCatalog(entry, fs.readFileSync(file), cfg.maximum_catalog_age_hours ?? 48);
  }

  for (const slug of slugs) {
    if (!STORE_SLUGS.includes(slug as StoreSlug)) continue;
    const storeSlug = slug as StoreSlug;
    const displayName = config.countries[country].stores[slug].display_name;
    const relPath = catalogRelPath(config, country, slug);
    const filePath = path.join(wranglingPath, relPath);
    const state = availability?.find((entry) => entry.store === slug);
    if (state && !isCatalogAvailable(state)) {
      // Clear serving data; wrangling retains the last-good recovery snapshot.
      saveStoreProducts(storeSlug, [], country);
      reports.push({ store: storeSlug, sourceFile: filePath, unavailable: true, totalRows: 0,
        seeded: 0, withBarcodeInSource: 0, seededWithBarcode: 0, skippedInvalidPrice: 0,
        skippedRejected: 0, missingUrl: 0, withPromo: 0 });
      continue;
    }
    reports.push(seedStoreFromWrangling(storeSlug, displayName, filePath, country, undefined, labelByUrl));
  }
  if (availability) saveCountryAvailability(country, availability);

  const total = reports.reduce((sum, r) => sum + r.seeded, 0);
  const totalBarcodes = reports.reduce((sum, r) => sum + r.seededWithBarcode, 0);
  logger.info(`Total products seeded for ${country}:`, total);
  logger.info(`Total with barcode for ${country}:`, totalBarcodes);
  return reports;
}

function parseLegacyPrice(p: string): number | null {
  const normalized = String(p).trim().replace(',', '.');
  if (!normalized) return null;
  const n = parseFloat(normalized);
  if (Number.isNaN(n) || n <= 0) return null;
  return n;
}

function normalizePromoText(o: string): string {
  return o
    .toLowerCase()
    .replace(/\u200b/g, '')
    .replace(/vandaag|vanaf\s+\w+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parsePromoText(o?: string): {
  promoType: PromoType;
  promoValue: number | null;
  promoQuantity: number | null;
} {
  const empty = { promoType: null, promoValue: null, promoQuantity: null };
  if (!o?.trim()) {
    return empty;
  }

  const text = normalizePromoText(o);
  // A basket meal deal cannot be converted to this listing's per-pack price.
  if (/\bmeal deal\b/.test(text)) return empty;
  // Count offers are not monetary totals. Require explicit free-item wording;
  // a bare integer without a currency is otherwise ambiguous.
  const countDeal = text.match(/\b(\d+)\s+for\s+(\d+)\b(?![.,\dp])/);
  if (countDeal && /\bcheapest (?:product|item) free\b/.test(text)) {
    const total = Number(countDeal[1]), pay = Number(countDeal[2]);
    if (pay > 0 && total > pay && total <= 100) return { promoType: 'BUNDLE_FREE', promoValue: pay, promoQuantity: total };
    return empty;
  }

  const bundleFree = text.match(/(\d+)\s*\+\s*(\d+)\s*gratis/);
  if (bundleFree) {
    const pay = parseInt(bundleFree[1], 10);
    const free = parseInt(bundleFree[2], 10);
    const total = pay + free;
    if (pay > 0 && total > pay) {
      return { promoType: 'BUNDLE_FREE', promoValue: pay, promoQuantity: total };
    }
  }

  if (/1\s*\+\s*1|1\+1/.test(text) && /gratis/.test(text)) {
    return { promoType: 'BOGO', promoValue: null, promoQuantity: null };
  }

  if (/2e\s*halve\s*prijs|2e\s*50\s*%\s*korting|2\s*\+\s*1\s*50/.test(text)) {
    return { promoType: 'SECOND_HALF', promoValue: 0.75, promoQuantity: 2 };
  }

  if (/2e\s*gratis|tweede\s*gratis|2\s*e\s*product\s*gratis/.test(text)) {
    return { promoType: 'BOGO', promoValue: null, promoQuantity: null };
  }

  const pct = text.match(/(\d+)\s*%/);
  if (pct) {
    return {
      promoType: 'PERCENTAGE',
      promoValue: parseInt(pct[1], 10) / 100,
      promoQuantity: null,
    };
  }

  const multi = text.match(/\b(\d+)\s*(?:voor|for)\s*(?:([£€])\s*(\d+(?:[.,]\d+)?)|(\d+)\s*p\b)/);
  if (multi) {
    const quantity = Number(multi[1]);
    const total = multi[4] ? Number(multi[4]) / 100 : Number(multi[3].replace(',', '.'));
    if (!Number.isFinite(total) || total <= 0 || quantity < 2 || quantity > 100) return empty;
    return {
      promoType: 'MULTI_BUY',
      promoValue: total,
      promoQuantity: quantity,
    };
  }

  return empty;
}

function stableProductId(storeSlug: StoreSlug, productName: string, size: string): string {
  const hash = crypto
    .createHash('sha1')
    .update(`${storeSlug}|${productName}|${size}`)
    .digest('hex')
    .slice(0, 12);
  return `${storeSlug}-${hash}`;
}

function resolveProductUrl(legacy: LegacyProduct): string | null {
  const candidate = legacy.productUrl || legacy.l || legacy.i;
  if (!candidate?.startsWith('http')) return null;
  return candidate;
}

/**
 * Prefer explicit catalog `b`. Jumbo DAM URLs embed real EANs; AH/PLUS/Dirk
 * image/CDN paths do not — never mine those (false-positive checksum hits).
 */
function resolveBarcode(legacy: LegacyProduct, storeSlug?: StoreSlug): string | null {
  if (legacy.b) {
    return normalizeBarcode(legacy.b);
  }
  if (storeSlug === 'jumbo') {
    for (const field of [legacy.l, legacy.i]) {
      const fromUrl = extractBarcodeFromJumboUrl(field);
      if (fromUrl) return fromUrl;
    }
  }
  return null;
}

export function legacyToScraped(
  legacy: LegacyProduct,
  store: string,
  storeSlug?: StoreSlug
): ScrapedProduct | null {
  const price = parseLegacyPrice(legacy.p);
  if (price == null) return null;

  const rawName = legacy.n?.trim() ?? '';
  if (shouldRejectProductName(rawName)) return null;

  const barcode = resolveBarcode(legacy, storeSlug);
  const size = legacy.s || 'stuk';
  const sanitized = sanitizeProductFields(rawName, size, barcode, {
    canonicalName: legacy.cn,
    identityKey: legacy.ik,
    brand: legacy.bn ?? null,
    weightInGrams: legacy.wg ?? null,
    packageSize: size,
    productName: rawName,
  });
  if (!sanitized) return null;

  const expiration = legacy.priceExpiresAt ? Date.parse(legacy.priceExpiresAt) : NaN;
  if ((legacy.sourceMethod === 'penny_jsonld' || legacy.priceExpiresAt) &&
      (!Number.isFinite(expiration) || expiration <= Date.now())) return null;
  const promo = parsePromoText(legacy.o);
  const observed = legacy.observedAt || legacy.scrapedAt;
  if (!observed || !Number.isFinite(Date.parse(observed))) return null;
  const scrapedAt = new Date(observed).toISOString();
  const weightInGrams = sanitized.weightInGrams;

  return {
    labelEvidence: normalizeLabelEvidence(legacy.labelEvidence, resolveProductUrl(legacy)),
    sourceMethod: typeof legacy.sourceMethod === 'string' && /^[a-z0-9_]{1,64}$/.test(legacy.sourceMethod) ? legacy.sourceMethod : undefined,
    priceType: legacy.priceType === 'regular' || legacy.priceType === 'promotion' || legacy.priceType === 'loyalty' ? legacy.priceType : undefined,
    productName: sanitized.productName,
    brand: sanitized.brand,
    packageSize: sanitized.packageSize,
    weightInGrams,
    price,
    unitPrice: weightInGrams ? price / (weightInGrams / 1000) : price,
    promoType: promo.promoType,
    promoValue: promo.promoValue,
    promoQuantity: promo.promoQuantity,
    promoValidUntil: Number.isFinite(expiration) ? new Date(expiration).toISOString() : null,
    store,
    productUrl: resolveProductUrl(legacy),
    scrapedAt,
    category: parseCategory(legacy.c),
    barcode,
    identityKey: sanitized.identityKey,
    canonicalName: sanitized.canonicalName,
  };
}

export function getWranglingPath(): string {
  const projectRoot = path.resolve(__dirname, '..', '..', '..');
  return process.env.WRANGLING_PATH || path.join(projectRoot, 'compears-data-wrangling');
}

export function seedStoreFromWrangling(
  storeSlug: StoreSlug,
  storeName: string,
  filePath: string,
  country: CountryCode = DEFAULT_COUNTRY,
  maxProducts = Number(process.env.SEED_MAX_PRODUCTS ?? 0) || undefined,
  labelByUrl: Map<string, unknown> = new Map()
): SeedReport {
  const report: SeedReport = {
    store: storeSlug,
    sourceFile: filePath,
    totalRows: 0,
    seeded: 0,
    withBarcodeInSource: 0,
    seededWithBarcode: 0,
    skippedInvalidPrice: 0,
    skippedRejected: 0,
    missingUrl: 0,
    withPromo: 0,
  };

  if (!fs.existsSync(filePath)) {
    logger.warn('Seed file not found:', filePath);
    return report;
  }

  const raw = fs.readFileSync(filePath, 'utf-8');
  const arr = JSON.parse(raw) as LegacyProduct[];
  if (!Array.isArray(arr)) {
    logger.warn('Expected JSON array at', filePath);
    return report;
  }

  report.totalRows = arr.length;
  for (const item of arr) {
    if (resolveBarcode(item, storeSlug)) report.withBarcodeInSource += 1;
  }

  const limit = maxProducts && maxProducts > 0 ? maxProducts : arr.length;
  const products: Product[] = [];

  for (let i = 0; i < Math.min(arr.length, limit); i++) {
    const item = arr[i];
    const productUrl = resolveProductUrl(item);
    const embeddedLabel = normalizeLabelEvidence(item.labelEvidence, productUrl);
    const refreshedLabel = normalizeLabelEvidence(labelByUrl.get(productUrl ?? ''), productUrl);
    const sourceLabel = refreshedLabel && (!embeddedLabel || Date.parse(refreshedLabel.observedAt) > Date.parse(embeddedLabel.observedAt)) ? refreshedLabel : embeddedLabel;
    const scraped = legacyToScraped(sourceLabel ? { ...item, labelEvidence: sourceLabel } : item, storeName, storeSlug);
    if (!scraped) {
      if (item.n && shouldRejectProductName(item.n)) {
        report.skippedRejected += 1;
      } else {
        report.skippedInvalidPrice += 1;
      }
      continue;
    }

    if (!scraped.productUrl) report.missingUrl += 1;
    if (scraped.promoType) report.withPromo += 1;

    // Existing watches/history reference this ID. Correct public dimensions
    // without re-keying previously published retailer listings.
    const id = stableProductId(storeSlug, scraped.productName, legacySizeLabelForId(item.s || 'stuk', item.wg));
    const product = toProduct(
      scraped,
      id,
      scraped.canonicalName ?? sanitizedFallbackName(scraped.productName),
      scraped.identityKey ?? id
    );
    if (product.barcode) report.seededWithBarcode += 1;
    products.push(product);
  }

  saveStoreProducts(storeSlug, products, country);
  report.seeded = products.length;
  const barcodePct =
    report.seeded > 0 ? Math.round((100 * report.seededWithBarcode) / report.seeded) : 0;
  logger.info(
    'Seeded',
    products.length,
    'products for',
    storeSlug,
    `(${report.seededWithBarcode} with barcode, ${barcodePct}%)`
  );
  return report;
}

function sanitizedFallbackName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function getAvailableStoreSlugs(): StoreSlug[] {
  return [...STORE_SLUGS];
}
