import { Op } from 'sequelize';
import sequelize from '../../config/db.js';
import BusinessProduct from './business_product.model.js';
import ProductInventoryMovement from './product_inventory_movement.model.js';
import BusinessCategory from '../business_category/business_category.model.js';
import BusinessProfile from '../business_profile/business_profile.model.js';
import BusinessCoverageArea from '../business_profile/business_coverage_area.model.js';
import SocietyBusinessAccess from '../business_profile/society_business_access.model.js';
import businessCoverageService from '../business_profile/business_coverage.service.js';
import { emitNotification } from '../notification/notification.service.js';
import {
  normalizeText,
  parseStringList,
  resolveCategoryFromMaster,
  resolveFilterTarget,
  productMatchesCategoryFilter,
  buildProductSearchHaystack,
  scoreProductSearch,
  scoreBusinessSearch,
  computeDidYouMean,
  buildSqlSearchSignals,
  buildEffectiveSynonymDictionaries,
  findBestFuzzyMatch,
} from '../business_category/category_matcher.helper.js';
import {
  getDynamicSynonymConfig,
  buildGeoBoundingBoxWhere,
  getCachedSearchPayload,
  setCachedSearchPayload,
  invalidateSearchQueryCache,
  logSearchEvent,
  getTrendingSearchTerms,
} from '../business_category/business_search_intelligence.service.js';
import * as businessOfferService from '../business_offer/business_offer.service.js';

const EPHEMERAL_MEDIA_RE = /^(blob:|data:|file:|content:|asset-library:|ph:\/\/|[a-zA-Z]:[/\\]|\/(data|storage|var|private|Users)\/)/i;

export const isEphemeralMediaUrl = (value) => {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && EPHEMERAL_MEDIA_RE.test(trimmed);
};

/**
 * Derive stock status from quantity and threshold
 */
const deriveStockStatus = (trackInventory, availableQty, threshold = 5) => {
  if (!trackInventory) return 'in_stock';
  const qty = parseInt(availableQty, 10) || 0;
  const thresh = parseInt(threshold, 10) || 5;
  if (qty <= 0) return 'out_of_stock';
  if (qty <= thresh) return 'low_stock';
  return 'in_stock';
};

const round2Price = (val) => Math.round((Number(val || 0) + Number.EPSILON) * 100) / 100;

const computeDiscountSummary = (mrp, sellingPrice) => {
  const cleanMrp = round2Price(mrp);
  const cleanSp = round2Price(sellingPrice);
  if (cleanMrp > 0 && cleanSp >= 0 && cleanMrp > cleanSp) {
    return {
      discount_type: 'percentage',
      discount_value: round2Price(((cleanMrp - cleanSp) / cleanMrp) * 100),
    };
  }
  return {
    discount_type: 'percentage',
    discount_value: 0,
  };
};

const sanitizeBulkPricingTiers = (rawTiers, baseSellingPrice = 0) => {
  const list = parseJsonArray(rawTiers).filter((b) => b && typeof b === 'object');
  const byQty = new Map();
  const refPrice = parseFloat(baseSellingPrice) || 0;

  for (const tier of list) {
    const minQty = parseInt(tier.min_qty ?? tier.minQty ?? 0, 10);
    if (!Number.isFinite(minQty) || minQty < 2) continue;

    const rawFixed = tier.fixed_price ?? tier.fixedPrice;
    const rawPct = tier.discount_percent ?? tier.discountPercent;
    const fixed = rawFixed !== undefined && rawFixed !== null && rawFixed !== ''
      ? parseFloat(rawFixed)
      : null;
    const pct = rawPct !== undefined && rawPct !== null && rawPct !== ''
      ? parseFloat(rawPct)
      : 0;

    if (fixed !== null && (!Number.isFinite(fixed) || fixed <= 0)) {
      continue;
    }
    if (fixed !== null && refPrice > 0 && fixed >= refPrice) {
      throw new Error(`Bulk tier (${minQty}+ qty) fixed price (${fixed}) must be less than selling price (${refPrice}).`);
    }
    if (fixed === null && (!Number.isFinite(pct) || pct <= 0 || pct >= 100)) {
      continue;
    }

    const normalizedPct = (fixed !== null && refPrice > 0)
      ? round2Price(((refPrice - fixed) / refPrice) * 100)
      : round2Price(pct);

    byQty.set(minQty, {
      min_qty: minQty,
      discount_percent: normalizedPct,
      fixed_price: fixed !== null ? round2Price(fixed) : null,
    });
  }

  return Array.from(byQty.values()).sort((a, b) => a.min_qty - b.min_qty);
};

/**
 * Calculate profit margin
 */
const calculateProfitMargin = (sellingPrice, costPrice) => {
  const sp = parseFloat(sellingPrice) || 0;
  const cp = parseFloat(costPrice);
  if (cp === null || cp === undefined || isNaN(cp) || cp < 0 || sp <= 0) return null;
  const margin = ((sp - cp) / sp) * 100;
  return parseFloat(margin.toFixed(2));
};

/**
 * Validate delivery coverage against active Location Master records
 */
export const validateLocationCoverage = async (coverage) => {
  if (!coverage || typeof coverage !== 'object') return;

  if (coverage.state_id) {
    const [states] = await sequelize.query(
      'SELECT id FROM states WHERE id = ? AND is_active = 1 AND is_deleted = 0',
      { replacements: [coverage.state_id] }
    );
    if (states.length === 0) {
      throw new Error(`Invalid or inactive state_id: ${coverage.state_id} in Location Master.`);
    }
  }

  if (coverage.district_id) {
    const [dists] = await sequelize.query(
      'SELECT id FROM districts WHERE id = ? AND is_active = 1 AND is_deleted = 0',
      { replacements: [coverage.district_id] }
    );
    if (dists.length === 0) {
      throw new Error(`Invalid or inactive district_id: ${coverage.district_id} in Location Master.`);
    }
  }

  const localityIds = Array.isArray(coverage.locality_ids)
    ? coverage.locality_ids
    : (Array.isArray(coverage.localities) ? coverage.localities.map(l => (typeof l === 'object' ? l.id : l)).filter(Boolean) : []);

  if (localityIds.length > 0) {
    const [localities] = await sequelize.query(
      `SELECT id FROM localities WHERE id IN (?) AND is_active = 1 AND is_deleted = 0`,
      { replacements: [localityIds] }
    );
    if (localities.length !== localityIds.length) {
      throw new Error('One or more selected localities do not exist or are inactive in Location Master.');
    }
  }

  const pincodes = Array.isArray(coverage.pincodes)
    ? coverage.pincodes.map(p => (typeof p === 'object' ? p.pincode : p)).filter(Boolean)
    : [];

  if (pincodes.length > 0) {
    const [pins] = await sequelize.query(
      `SELECT pincode FROM pincodes WHERE pincode IN (?) AND is_active = 1 AND is_deleted = 0`,
      { replacements: [pincodes] }
    );
    if (pins.length !== pincodes.length) {
      throw new Error('One or more selected pincodes do not exist or are inactive in Location Master.');
    }
  }
};

const normalizeNullableFields = (data, keys) => {
  for (const k of keys) {
    if (data[k] === '' || data[k] === undefined) {
      if (k in data && data[k] === '') data[k] = null;
    }
  }
};

const parseJsonArray = (val) => {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return [];
};

const splitOutsideParens = (input, delimiter = '/') => {
  const parts = [];
  let current = '';
  let depth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    if (ch === delimiter && depth === 0) {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = '';
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts;
};

export const resolveVariantAttributes = (variant = {}) => {
  const explicit = variant?.attributes;
  if (explicit && typeof explicit === 'object' && !Array.isArray(explicit)) {
    const clean = {};
    for (const [k, v] of Object.entries(explicit)) {
      const key = String(k ?? '').trim();
      const val = String(v ?? '').trim();
      if (key && val) clean[key] = val;
    }
    if (Object.keys(clean).length > 0) return clean;
  }

  const rawName = String(variant?.name ?? '').trim();
  const rawValue = String(variant?.value ?? '').trim();
  if (!rawValue) return {};

  const valParts = rawValue.split(/\s+\/\s+/).map((p) => p.trim()).filter(Boolean);
  if (valParts.length <= 1) {
    return { [rawName || 'Option']: rawValue };
  }

  const nameParts = rawName ? splitOutsideParens(rawName, '/') : [];
  if (nameParts.length === valParts.length) {
    const out = {};
    for (let i = 0; i < nameParts.length; i++) {
      out[nameParts[i]] = valParts[i];
    }
    return out;
  }

  const out = {};
  for (let i = 0; i < valParts.length; i++) {
    const axisName = nameParts[i] || `Option ${i + 1}`;
    out[axisName] = valParts[i];
  }
  return out;
};

const naturalMeasureRank = (raw) => {
  const s = String(raw ?? '').trim().toLowerCase();
  const sizeOrder = {
    xxxs: 1, xxs: 2, xs: 3, s: 4, small: 4, m: 5, medium: 5, l: 6, large: 6,
    xl: 7, xxl: 8, '2xl': 8, xxxl: 9, '3xl': 9, '4xl': 10, '5xl': 11,
    'free size': 99, single: 1, 'single pack': 1, '1 unit': 1, piece: 1,
    'family pack': 999, 'combo pack': 998,
  };
  if (Object.prototype.hasOwnProperty.call(sizeOrder, s)) return sizeOrder[s];

  const parenMatch = s.match(/^([a-z0-9]+)\s*\(/);
  if (parenMatch && Object.prototype.hasOwnProperty.call(sizeOrder, parenMatch[1])) {
    return sizeOrder[parenMatch[1]];
  }

  const packMatch = s.match(/^(?:pack|box|set)\s*(?:of)?\s*(\d+(?:\.\d+)?)$/);
  if (packMatch) return parseFloat(packMatch[1]);

  const measureMatch = s.match(/^(\d+(?:\.\d+)?)\s*(mg|g|gm|gms|gram|grams|kg|kgs|ml|l|ltr|litre|litres|mb|gb|tb|inch|in|mm|cm|m|ft)$/);
  if (measureMatch) {
    const numVal = parseFloat(measureMatch[1]);
    if (!Number.isFinite(numVal)) return null;
    switch (measureMatch[2]) {
      case 'mg': return numVal * 0.001;
      case 'g': case 'gm': case 'gms': case 'gram': case 'grams': return numVal;
      case 'kg': case 'kgs': return numVal * 1000;
      case 'ml': return numVal;
      case 'l': case 'ltr': case 'litre': case 'litres': return numVal * 1000;
      case 'mb': return numVal;
      case 'gb': return numVal * 1024;
      case 'tb': return numVal * 1024 * 1024;
      case 'mm': return numVal;
      case 'cm': return numVal * 10;
      case 'm': return numVal * 1000;
      default: return numVal;
    }
  }

  const ukMatch = s.match(/^uk\s*(\d+(?:\.\d+)?)$/);
  if (ukMatch) return parseFloat(ukMatch[1]);

  if (/^\d+(?:\.\d+)?$/.test(s)) return parseFloat(s);
  return null;
};

const sortAxisValues = (values = []) => {
  if (!Array.isArray(values) || values.length <= 1) return values;
  const indexed = values.map((v, idx) => ({ v, idx, rank: naturalMeasureRank(v) }));
  const rankedCount = indexed.filter((item) => item.rank !== null).length;
  if (rankedCount < Math.ceil(values.length / 2)) return values;
  return indexed
    .sort((a, b) => {
      if (a.rank !== null && b.rank !== null && a.rank !== b.rank) return a.rank - b.rank;
      if (a.rank !== null && b.rank === null) return -1;
      if (a.rank === null && b.rank !== null) return 1;
      return a.idx - b.idx;
    })
    .map((item) => item.v);
};

export const buildVariantAxes = (variants = []) => {
  if (!Array.isArray(variants) || variants.length === 0) return [];
  const axisOrder = [];
  const axisValuesMap = new Map();

  for (const v of variants) {
    if (String(v?.status || 'active').toLowerCase() === 'inactive') continue;
    const attrs = resolveVariantAttributes(v);
    for (const [k, val] of Object.entries(attrs)) {
      if (!axisValuesMap.has(k)) {
        axisOrder.push(k);
        axisValuesMap.set(k, new Set());
      }
      axisValuesMap.get(k).add(val);
    }
  }

  return axisOrder.map((name) => ({
    name,
    values: sortAxisValues(Array.from(axisValuesMap.get(name))),
  }));
};

/**
 * Enterprise Validation & Sanitization helper for all product fields
 */
export const validateAndSanitizeProductPayload = async (raw, isUpdate = false, productId = null) => {
  const data = { ...raw };

  // Never allow client-supplied primary keys (e.g. 'prod_...') to overwrite DB AUTO_INCREMENT id
  delete data.id;
  if (!isUpdate) {
    delete data.created_at;
    delete data.updatedAt;
    delete data.is_deleted;
    delete data.deletedRemarks;
  }

  // Normalize business_id alias and verify parent business exists on creation
  const rawBizId = data.business_id ?? data.businessId;
  if (rawBizId !== undefined && rawBizId !== null) {
    data.business_id = parseInt(rawBizId, 10);
  }
  delete data.businessId;

  if (!isUpdate) {
    if (!data.business_id || isNaN(data.business_id)) {
      throw new Error('A valid numeric business_id is required.');
    }
    const biz = await BusinessProfile.findOne({ where: { id: data.business_id, is_deleted: false } });
    if (!biz) {
      throw new Error(`Business profile #${data.business_id} does not exist or has been removed.`);
    }
  }

  // Convert empty strings on optional numeric/date/string columns to null for strict MySQL/MariaDB types
  normalizeNullableFields(data, [
    'brand', 'subcategory_id', 'subcategory_name', 'primary_image', 'video_url',
    'cost_price', 'hsn_code', 'min_selling_price', 'max_stock_capacity',
    'free_delivery_above', 'max_order_quantity', 'barcode', 'batch_number',
    'mfg_date', 'expiry_date', 'shelf_life', 'storage_instructions',
    'manufacturer_details', 'fssai_license', 'replacement_policy',
    'warranty_details', 'care_instructions', 'disclaimer', 'store_warehouse',
  ]);

  // 0. Validate, resolve & inherit category metadata cleanly against business_categories & parent shop
  const shouldResolveCategory =
    !isUpdate || 'category_id' in data || 'category_name' in data;
  if (shouldResolveCategory) {
    const categoryMaster = await BusinessCategory.findAll({
      where: { is_deleted: false },
      attributes: ['id', 'name'],
      raw: true,
    });
    let resolved = resolveCategoryFromMaster(data.category_id, data.category_name, categoryMaster);

    // On create (or if explicitly empty), inherit the parent business shop's category
    if (!isUpdate && !resolved.category_id && !resolved.category_name && data.business_id) {
      const parentShop = await BusinessProfile.findOne({
        where: { id: data.business_id, is_deleted: false },
        include: [
          {
            model: BusinessCategory,
            as: 'category',
            attributes: ['id', 'name'],
            required: false,
          },
        ],
      });
      if (parentShop) {
        resolved = resolveCategoryFromMaster(
          parentShop.category_id,
          parentShop.category?.name || parentShop.serviceCategory,
          categoryMaster
        );
      }
    }

    data.category_id = resolved.category_id || null;
    if (resolved.master_category_name || resolved.category_name) {
      data.category_name = resolved.master_category_name || resolved.category_name;
    } else if ('category_name' in data && !data.category_name) {
      data.category_name = 'General';
    }
  }

  // 1. SKU validation (unique index covers ALL rows in business_products regardless of is_deleted)
  if (!isUpdate && (!data.sku || String(data.sku).trim().length === 0)) {
    data.sku = `SKU-${Date.now().toString().slice(-7)}`;
  }
  if (data.sku !== undefined && data.sku !== null) {
    const trimmedSku = String(data.sku).trim().slice(0, 90);
    if (trimmedSku.length === 0) {
      if (isUpdate) {
        delete data.sku;
      } else {
        data.sku = `SKU-${Date.now().toString().slice(-7)}`;
      }
    } else {
      data.sku = trimmedSku;
    }
  }
  const businessId = data.business_id;
  if (businessId && data.sku) {
    const existingSkuWhere = {
      business_id: businessId,
      sku: data.sku,
    };
    if (productId) {
      existingSkuWhere.id = { [Op.ne]: productId };
    }
    const existing = await BusinessProduct.findOne({ where: existingSkuWhere });
    if (existing) {
      data.sku = `${data.sku.slice(0, 84)}-${Date.now().toString().slice(-5)}`;
    }
  }

  // 2. Pricing validation
  if (data.mrp !== undefined || data.selling_price !== undefined) {
    const rawMrp =
      data.mrp !== undefined && data.mrp !== null && data.mrp !== ''
        ? parseFloat(data.mrp)
        : NaN;
    let sellingPrice = data.selling_price !== undefined ? parseFloat(data.selling_price) : 0;
    if (isNaN(sellingPrice) || sellingPrice < 0) sellingPrice = 0;
    if (Number.isFinite(rawMrp) && rawMrp > 0 && sellingPrice > rawMrp) {
      throw new Error('Selling price cannot exceed MRP.');
    }
    let mrp = Number.isFinite(rawMrp) && rawMrp > 0 ? rawMrp : sellingPrice;
    if (sellingPrice > mrp) {
      mrp = sellingPrice;
    }
    data.mrp = round2Price(mrp);
    data.selling_price = round2Price(sellingPrice);
    const discountMeta = computeDiscountSummary(data.mrp, data.selling_price);
    data.discount_type = discountMeta.discount_type;
    data.discount_value = discountMeta.discount_value;

    if (data.cost_price !== undefined && data.cost_price !== null) {
      const cp = parseFloat(data.cost_price);
      data.cost_price = isNaN(cp) || cp < 0 ? null : round2Price(cp);
    }
    if (data.min_selling_price !== undefined && data.min_selling_price !== null) {
      const msp = parseFloat(data.min_selling_price);
      data.min_selling_price = isNaN(msp) || msp < 0 ? null : round2Price(msp);
      if (data.min_selling_price !== null && data.selling_price < data.min_selling_price) {
        throw new Error(`Selling price (${data.selling_price}) cannot be below Minimum Selling Price (${data.min_selling_price}).`);
      }
    }
  } else if (data.min_selling_price !== undefined && data.min_selling_price !== null) {
    const msp = parseFloat(data.min_selling_price);
    data.min_selling_price = isNaN(msp) || msp < 0 ? null : round2Price(msp);
  }

  // 3. Media & JSON array fields (satisfy MariaDB json_valid check constraints)
  if (typeof data.primary_image === 'string') {
    data.primary_image = data.primary_image.trim();
    if (isEphemeralMediaUrl(data.primary_image)) {
      throw new Error('Temporary local or browser blob image paths cannot be saved directly. Upload the image file first.');
    }
  }
  if (data.images !== undefined) {
    const parsedImgs = parseJsonArray(data.images)
      .filter((u) => typeof u === 'string' && u.trim().length > 0)
      .map((u) => u.trim());
    const invalidImg = parsedImgs.find((u) => isEphemeralMediaUrl(u));
    if (invalidImg) {
      throw new Error('Temporary local or browser blob image paths in gallery cannot be saved directly. Upload images first.');
    }
    data.images = parsedImgs.slice(0, 10);
  }
  if (data.tags !== undefined) {
    data.tags = parseJsonArray(data.tags).map((t) => String(t).trim()).filter(Boolean);
  }
  if (data.search_keywords !== undefined) {
    data.search_keywords = parseJsonArray(data.search_keywords).map((k) => String(k).trim()).filter(Boolean);
  }
  if (data.bulk_pricing !== undefined) {
    data.bulk_pricing = sanitizeBulkPricingTiers(data.bulk_pricing, data.selling_price ?? 0);
  }

  if (data.video_url !== undefined && data.video_url !== null) {
    data.video_url = String(data.video_url).trim();
    if (data.video_url.length === 0) {
      data.video_url = null;
    } else if (isEphemeralMediaUrl(data.video_url)) {
      throw new Error('Temporary local or browser blob video paths cannot be saved directly. Upload the video or paste a valid URL.');
    }
  }

  // 4. Dynamic & Custom Specifications (attributes)
  if (data.attributes !== undefined && data.attributes !== null) {
    let attrs = data.attributes;
    if (typeof attrs === 'string') {
      try {
        attrs = JSON.parse(attrs);
      } catch {
        attrs = {};
      }
    }
    if (typeof attrs === 'object' && !Array.isArray(attrs)) {
      const cleanAttrs = {};
      for (const [key, val] of Object.entries(attrs)) {
        const cleanKey = String(key).trim();
        if (cleanKey.length > 0 && val !== null && val !== undefined) {
          cleanAttrs[cleanKey] = typeof val === 'string' ? val.trim() : val;
        }
      }
      data.attributes = cleanAttrs;
    } else {
      data.attributes = {};
    }
  }

  // 5. Variants validation
  if (data.has_variants === true || data.has_variants === 'true') {
    data.has_variants = true;
    let variantsArr = data.variants;
    if (typeof variantsArr === 'string') {
      try {
        variantsArr = JSON.parse(variantsArr);
      } catch {
        variantsArr = [];
      }
    }
    if (Array.isArray(variantsArr) && variantsArr.length > 0) {
      const seenSkus = new Set();
      data.variants = variantsArr.map((v, idx) => {
        const vSku = v.sku ? String(v.sku).trim() : `${data.sku || 'SKU'}-V${idx + 1}`;
        if (seenSkus.has(vSku.toLowerCase())) {
          throw new Error(`Duplicate variant SKU detected: "${vSku}". Each variant must have a unique SKU.`);
        }
        seenSkus.add(vSku.toLowerCase());

        const explicitVarMrp = v.mrp !== undefined && v.mrp !== null && v.mrp !== '' ? parseFloat(v.mrp) : NaN;
        const rawVarSp = v.selling_price ?? v.sellingPrice;
        const parsedVarSp = rawVarSp !== undefined && rawVarSp !== null && rawVarSp !== ''
          ? parseFloat(rawVarSp)
          : (parseFloat(data.selling_price) || 0);
        const vSp = round2Price(Math.max(0, isNaN(parsedVarSp) ? 0 : parsedVarSp));

        let vMrp = !isNaN(explicitVarMrp) && explicitVarMrp > 0
          ? round2Price(explicitVarMrp)
          : round2Price(Math.max(parseFloat(data.mrp) || 0, vSp));

        if (!isNaN(explicitVarMrp) && explicitVarMrp > 0 && vSp > vMrp) {
          throw new Error(`Variant "${v.value || v.name || vSku}" selling price (${vSp}) cannot exceed MRP (${vMrp}).`);
        }

        const rawVarCp = v.cost_price ?? v.costPrice;
        const parsedVarCp = rawVarCp !== undefined && rawVarCp !== null && rawVarCp !== ''
          ? parseFloat(rawVarCp)
          : null;
        const vCp = parsedVarCp !== null && !isNaN(parsedVarCp) && parsedVarCp >= 0
          ? round2Price(parsedVarCp)
          : null;

        const resolvedAttrs = resolveVariantAttributes(v);
        return {
          id: v.id || `var-${Date.now()}-${idx}`,
          name: v.name || Object.keys(resolvedAttrs).join('/'),
          value: v.value || Object.values(resolvedAttrs).join(' / '),
          sku: vSku,
          image: v.image || null,
          mrp: vMrp,
          selling_price: vSp,
          cost_price: vCp,
          stock: Math.max(0, parseInt(v.stock, 10) || 0),
          barcode: v.barcode ? String(v.barcode).trim() : null,
          status: v.status || 'active',
          attributes: resolvedAttrs,
        };
      });
    } else {
      data.variants = [];
    }
  } else if (data.has_variants === false || data.has_variants === 'false') {
    data.has_variants = false;
  }

  // 6. Delivery coverage validation
  if (data.delivery_coverage) {
    await validateLocationCoverage(data.delivery_coverage);
  }

  return data;
};

/**
 * Create a new product with optional initial inventory movement
 */
export const createProduct = async (rawProductData, userId, isGlobalAdmin = false) => {
  const productData = await validateAndSanitizeProductPayload(rawProductData, false);

  const parentBusiness = await BusinessProfile.findOne({
    where: { id: productData.business_id, is_deleted: false },
    attributes: ['id', 'is_verified', 'verification_status'],
  });
  if (!parentBusiness) {
    const err = new Error('Business profile not found.');
    err.statusCode = 404;
    throw err;
  }

  const normalizedStatus = productData.status || 'active';
  if (!isGlobalAdmin && parentBusiness.verification_status === 'rejected' && normalizedStatus !== 'draft') {
    const err = new Error('Your business KYC was rejected. Please resolve & resubmit KYC before publishing products.');
    err.statusCode = 403;
    throw err;
  }

  const transaction = await sequelize.transaction();
  try {
    const mrp = parseFloat(productData.mrp) || 0;
    const sellingPrice = parseFloat(productData.selling_price) || 0;
    const costPrice = productData.cost_price ? parseFloat(productData.cost_price) : null;
    const trackInventory = productData.track_inventory !== false;
    const availableQty = parseInt(productData.available_quantity, 10) || 0;
    const lowStockThreshold = parseInt(productData.low_stock_threshold, 10) || 5;

    const stockStatus = deriveStockStatus(trackInventory, availableQty, lowStockThreshold);
    const profitMargin = calculateProfitMargin(sellingPrice, costPrice);

    // If category_id provided and category_name missing, fetch it
    let categoryName = productData.category_name;
    if (productData.category_id && !categoryName) {
      const cat = await BusinessCategory.findByPk(productData.category_id);
      if (cat) categoryName = cat.name;
    }

    // Store KYC gate: only verified businesses (or admins) can auto-approve active listings;
    // unverified businesses keep newly submitted products held as 'pending'.
    const canAutoApprove = isGlobalAdmin || Boolean(parentBusiness.is_verified);
    const approvalStatus = normalizedStatus === 'draft'
      ? (productData.approval_status === 'approved' && canAutoApprove ? 'approved' : 'draft')
      : !canAutoApprove
        ? 'pending'
        : (productData.approval_status && productData.approval_status !== 'pending'
            ? productData.approval_status
            : 'approved');

    const payload = {
      ...productData,
      mrp,
      selling_price: sellingPrice,
      cost_price: costPrice,
      profit_margin: profitMargin,
      track_inventory: trackInventory,
      available_quantity: availableQty,
      low_stock_threshold: lowStockThreshold,
      stock_status: stockStatus,
      category_name: categoryName,
      status: normalizedStatus,
      approval_status: approvalStatus,
      attributes: productData.attributes || {},
      images: productData.images || [],
      video_url: productData.video_url || null,
      variants: productData.variants || [],
      created_by: userId || productData.created_by || null,
      created_at: new Date(),
      updatedAt: new Date(),
    };

    const product = await BusinessProduct.create(payload, { transaction });
    const createdProductId = Number(product.id);
    if (!createdProductId || isNaN(createdProductId)) {
      throw new Error('Failed to generate numeric database ID for product.');
    }

    // If initial stock is tracked and > 0, log initial movement
    if (trackInventory && availableQty > 0) {
      await ProductInventoryMovement.create({
        product_id: createdProductId,
        business_id: product.business_id,
        previous_quantity: 0,
        new_quantity: availableQty,
        adjustment_quantity: availableQty,
        reason: 'initial_stock',
        performed_by: userId ? `User #${userId}` : 'Business Owner',
        notes: 'Initial inventory added on product creation',
        timestamp: new Date(),
      }, { transaction });
    }

    await transaction.commit();
    invalidateSearchQueryCache().catch(() => {});
    return await getProductById(createdProductId);
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
};

/**
 * Get products for a business with filtering, pagination and sorting
 */
export const getProductsByBusiness = async (businessId, query = {}) => {
  const where = {
    business_id: businessId,
    is_deleted: false,
  };

  // Status Filter
  if (query.status && query.status !== 'all') {
    if (query.status === 'low_stock' || query.status === 'out_of_stock') {
      where.stock_status = query.status;
    } else {
      where.status = query.status;
    }
  }

  // Approval Status filter
  if (query.approval_status && query.approval_status !== 'all') {
    where.approval_status = query.approval_status;
  }

  // Stock status filter
  if (query.stock_status && query.stock_status !== 'all') {
    where.stock_status = query.stock_status;
  }

  // Category filter
  if (query.category_id) {
    where.category_id = query.category_id;
  }

  // Subcategory filter
  if (query.subcategory_id) {
    where.subcategory_id = query.subcategory_id;
  }

  // Brand filter
  if (query.brand) {
    where.brand = query.brand;
  }

  // Search keyword in name, brand, SKU or barcode
  if (query.search) {
    const s = `%${query.search.trim()}%`;
    where[Op.or] = [
      { name: { [Op.like]: s } },
      { brand: { [Op.like]: s } },
      { sku: { [Op.like]: s } },
      { barcode: { [Op.like]: s } },
    ];
  }

  // Price Range
  if (query.min_price || query.max_price) {
    where.selling_price = {};
    if (query.min_price) where.selling_price[Op.gte] = parseFloat(query.min_price);
    if (query.max_price) where.selling_price[Op.lte] = parseFloat(query.max_price);
  }

  // Sorting
  let order = [['created_at', 'DESC']];
  if (query.sort === 'oldest') {
    order = [['created_at', 'ASC']];
  } else if (query.sort === 'price_asc') {
    order = [['selling_price', 'ASC']];
  } else if (query.sort === 'price_desc') {
    order = [['selling_price', 'DESC']];
  } else if (query.sort === 'stock_asc' || query.sort === 'lowest_stock') {
    order = [['available_quantity', 'ASC']];
  } else if (query.sort === 'stock_desc') {
    order = [['available_quantity', 'DESC']];
  } else if (query.sort === 'name_asc') {
    order = [['name', 'ASC']];
  } else if (query.sort === 'recently_updated') {
    order = [['updatedAt', 'DESC']];
  } else if (query.sort === 'best_selling') {
    order = [['is_bestseller', 'DESC'], ['created_at', 'DESC']];
  }

  const page = parseInt(query.page, 10) || 1;
  const limit = parseInt(query.limit, 10) || 50;
  const offset = (page - 1) * limit;

  const { rows, count } = await BusinessProduct.findAndCountAll({
    where,
    order,
    limit,
    offset,
    include: [
      { model: BusinessCategory, as: 'category', attributes: ['id', 'name', 'icon'] },
    ],
  });

  return {
    items: rows,
    total: count,
    page,
    totalPages: Math.ceil(count / limit),
  };
};

/**
 * Get product counts by status & stock for dashboard stats cards
 */
export const getProductStats = async (businessId) => {
  const baseWhere = { business_id: businessId, is_deleted: false };

  const [total, active, draft, lowStock, outOfStock, pendingApproval] = await Promise.all([
    BusinessProduct.count({ where: baseWhere }),
    BusinessProduct.count({ where: { ...baseWhere, status: 'active' } }),
    BusinessProduct.count({ where: { ...baseWhere, status: 'draft' } }),
    BusinessProduct.count({ where: { ...baseWhere, stock_status: 'low_stock' } }),
    BusinessProduct.count({ where: { ...baseWhere, stock_status: 'out_of_stock' } }),
    BusinessProduct.count({ where: { ...baseWhere, approval_status: 'pending' } }),
  ]);

  return {
    total,
    active,
    draft,
    lowStock,
    outOfStock,
    pendingApproval,
  };
};

/**
 * Get product details by ID including recent inventory movements
 */
export const getProductById = async (id) => {
  return await BusinessProduct.findOne({
    where: { id, is_deleted: false },
    include: [
      { model: BusinessCategory, as: 'category', attributes: ['id', 'name', 'icon'] },
      {
        model: ProductInventoryMovement,
        as: 'inventory_movements',
        limit: 20,
        order: [['timestamp', 'DESC']],
      },
    ],
  });
};

/**
 * Update an existing product
 */
export const updateProduct = async (id, rawUpdateData, userId, isGlobalAdmin = false) => {
  const product = await BusinessProduct.findOne({ where: { id, is_deleted: false } });
  if (!product) return null;

  const updateData = await validateAndSanitizeProductPayload(rawUpdateData, true, id);

  const sellingPrice = updateData.selling_price !== undefined ? parseFloat(updateData.selling_price) : parseFloat(product.selling_price);
  const mrpPrice = updateData.mrp !== undefined ? parseFloat(updateData.mrp) : parseFloat(product.mrp);
  const effectiveMrp = mrpPrice > 0 ? Math.max(mrpPrice, sellingPrice) : sellingPrice;
  const costPrice = updateData.cost_price !== undefined
    ? (updateData.cost_price === null ? null : parseFloat(updateData.cost_price))
    : (product.cost_price !== null ? parseFloat(product.cost_price) : null);
  const minSellingPrice = updateData.min_selling_price !== undefined
    ? updateData.min_selling_price
    : (product.min_selling_price !== null ? parseFloat(product.min_selling_price) : null);
  if (minSellingPrice !== null && !isNaN(minSellingPrice) && sellingPrice < minSellingPrice) {
    throw new Error(`Selling price (${sellingPrice}) cannot be below Minimum Selling Price (${minSellingPrice}).`);
  }
  const discountMeta = computeDiscountSummary(effectiveMrp, sellingPrice);
  const trackInventory = updateData.track_inventory !== undefined ? updateData.track_inventory : product.track_inventory;
  const availableQty = updateData.available_quantity !== undefined ? parseInt(updateData.available_quantity, 10) : product.available_quantity;
  const lowStockThreshold = updateData.low_stock_threshold !== undefined ? parseInt(updateData.low_stock_threshold, 10) : product.low_stock_threshold;

  const stockStatus = deriveStockStatus(trackInventory, availableQty, lowStockThreshold);
  const profitMargin = calculateProfitMargin(sellingPrice, costPrice);

  const cleanData = { ...updateData };
  if (rawUpdateData.bulk_pricing !== undefined) {
    cleanData.bulk_pricing = sanitizeBulkPricingTiers(rawUpdateData.bulk_pricing, sellingPrice);
  }
  cleanData.mrp = round2Price(effectiveMrp);
  cleanData.selling_price = round2Price(sellingPrice);
  cleanData.discount_type = discountMeta.discount_type;
  cleanData.discount_value = discountMeta.discount_value;
  if (product.approval_status === 'draft' && cleanData.status === 'active' && !cleanData.approval_status) {
    // Check if parent business is verified — only then allow auto-approve
    const parentBusiness = await BusinessProfile.findOne({
      where: { id: product.business_id, is_deleted: false },
      attributes: ['id', 'is_verified', 'verification_status'],
    });
    const isParentVerified = Boolean(parentBusiness?.is_verified);
    cleanData.approval_status = (isGlobalAdmin || isParentVerified) ? 'approved' : 'pending';
  }
  // Non-admin users cannot self-approve pending/rejected products
  if (!isGlobalAdmin) {
    if (!(product.approval_status === 'draft' && cleanData.status === 'active')) {
      delete cleanData.approval_status;
    }
  }

  const payload = {
    ...cleanData,
    stock_status: stockStatus,
    profit_margin: profitMargin,
    updated_by: userId || updateData.updated_by || null,
    updatedAt: new Date(),
  };

  // If quantity changed directly in updateData, log movement
  if (updateData.available_quantity !== undefined && availableQty !== product.available_quantity) {
    const diff = availableQty - product.available_quantity;
    await ProductInventoryMovement.create({
      product_id: product.id,
      business_id: product.business_id,
      previous_quantity: product.available_quantity,
      new_quantity: availableQty,
      adjustment_quantity: diff,
      reason: diff > 0 ? 'restock' : 'correction',
      performed_by: userId ? `User #${userId}` : 'Business Owner',
      notes: updateData.adjustment_notes || 'Product stock updated via edit form',
      timestamp: new Date(),
    });
  }

  await product.update(payload);
  invalidateSearchQueryCache().catch(() => {});
  return await getProductById(id);
};

const notifyProductModeration = async (product, adminUserId, status, rejectionReason = null) => {
  try {
    const biz = await BusinessProfile.findOne({
      where: { id: product.business_id, is_deleted: false },
      attributes: ['id', 'userId'],
    });
    if (!biz?.userId) return;
    const approved = status === 'approved';
    await emitNotification({
      recipientId: biz.userId,
      actorId: adminUserId || null,
      type: 'product_approval',
      title: approved ? 'Product Approved by Admin' : 'Product Needs Updates',
      message: approved
        ? `${product.name} has been approved and is now live on your storefront!`
        : `${product.name} was rejected: ${rejectionReason || 'Please review marketplace guidelines.'}`,
      data: {
        profileRole: 'business',
        targetRole: 'business',
        businessId: product.business_id,
        productId: product.id,
        status,
      },
      preferenceKey: 'account_updates',
      sendPush: true,
    });
  } catch (_) {}
};

/**
 * Admin: Approve a product
 */
export const approveProduct = async (productId, adminUserId, notes = null) => {
  const product = await BusinessProduct.findOne({
    where: { id: productId, is_deleted: false },
  });
  if (!product) return null;

  const approvalHistory = Array.isArray(product.approval_history)
    ? [...product.approval_history]
    : [];

  approvalHistory.push({
    action: 'approved',
    admin_id: adminUserId,
    timestamp: new Date().toISOString(),
    notes: notes || 'Product approved by administrator',
  });

  await product.update({
    approval_status: 'approved',
    rejection_reason: null,
    approval_history: approvalHistory,
    status: product.status === 'draft' ? 'active' : product.status,
    updated_by: adminUserId,
    updatedAt: new Date(),
  });

  invalidateSearchQueryCache().catch(() => {});
  await notifyProductModeration(product, adminUserId, 'approved');
  return product;
};

/**
 * Admin: Reject a product
 */
export const rejectProduct = async (productId, adminUserId, reason) => {
  const product = await BusinessProduct.findOne({
    where: { id: productId, is_deleted: false },
  });
  if (!product) return null;

  const approvalHistory = Array.isArray(product.approval_history)
    ? [...product.approval_history]
    : [];

  approvalHistory.push({
    action: 'rejected',
    admin_id: adminUserId,
    timestamp: new Date().toISOString(),
    notes: reason || 'Product rejected by administrator',
  });

  await product.update({
    approval_status: 'rejected',
    rejection_reason: reason || 'Product details did not meet marketplace guidelines.',
    approval_history: approvalHistory,
    updated_by: adminUserId,
    updatedAt: new Date(),
  });

  invalidateSearchQueryCache().catch(() => {});
  await notifyProductModeration(product, adminUserId, 'rejected', product.rejection_reason);
  return product;
};

/**
 * Adjust stock transactionally with audit ledger
 */
export const adjustStock = async (id, { adjustment, newQuantity, reason, performedBy, orderId, notes }) => {
  const transaction = await sequelize.transaction();
  try {
    const product = await BusinessProduct.findOne({
      where: { id, is_deleted: false },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!product) {
      await transaction.rollback();
      return null;
    }

    const prevQty = product.available_quantity;
    let nextQty = prevQty;
    let delta = 0;

    if (newQuantity !== undefined && newQuantity !== null) {
      nextQty = Math.max(0, parseInt(newQuantity, 10));
      delta = nextQty - prevQty;
    } else if (adjustment !== undefined && adjustment !== null) {
      delta = parseInt(adjustment, 10);
      nextQty = Math.max(0, prevQty + delta);
    }

    const stockStatus = deriveStockStatus(product.track_inventory, nextQty, product.low_stock_threshold);

    await product.update({
      available_quantity: nextQty,
      stock_status: stockStatus,
      updatedAt: new Date(),
    }, { transaction });

    await ProductInventoryMovement.create({
      product_id: product.id,
      business_id: product.business_id,
      previous_quantity: prevQty,
      new_quantity: nextQty,
      adjustment_quantity: delta,
      reason: reason || (delta >= 0 ? 'restock' : 'correction'),
      performed_by: performedBy || 'Business Owner',
      order_id: orderId || null,
      notes: notes || null,
      timestamp: new Date(),
    }, { transaction });

    await transaction.commit();
    invalidateSearchQueryCache().catch(() => {});
    return await getProductById(id);
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
};

/**
 * ── INVENTORY LIFECYCLE FOR ORDERS ──
 */

const adjustVariantStock = (variants, variantId, delta, enforceAvailable = false) => {
  if (!variantId || !Array.isArray(variants) || variants.length === 0) {
    return { matched: false, updatedVariants: variants };
  }
  let matched = false;
  const updatedVariants = variants.map((v) => {
    if (!v || String(v.id) !== String(variantId)) return v;
    matched = true;
    const prevStock = Number(v.stock ?? 0);
    if (enforceAvailable && prevStock + delta < 0) {
      throw new Error(`INSUFFICIENT_STOCK: Only ${prevStock} available for variant ${v.name || ''}: ${v.value || v.id}.`);
    }
    return {
      ...v,
      stock: Math.max(0, prevStock + delta),
    };
  });
  return { matched, updatedVariants };
};

export const reserveStock = async (
  productId,
  quantity,
  orderId,
  performedBy = 'System Checkout',
  options = {}
) => {
  const { transaction: externalTx = null, variantId = null } = options || {};
  const ownsTx = !externalTx;
  const transaction = externalTx || (await sequelize.transaction());
  try {
    const product = await BusinessProduct.findOne({
      where: { id: productId, is_deleted: false },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!product) {
      if (ownsTx) await transaction.rollback();
      throw new Error(`Product #${productId} not found.`);
    }

    const qty = parseInt(quantity, 10);
    if (isNaN(qty) || qty <= 0) {
      if (ownsTx) await transaction.rollback();
      throw new Error('Quantity must be greater than zero.');
    }

    if (product.track_inventory && product.available_quantity < qty && !product.allow_backorder) {
      if (ownsTx) await transaction.rollback();
      throw new Error(`INSUFFICIENT_STOCK: Only ${product.available_quantity} available for ${product.name}.`);
    }

    const variantUpdate = adjustVariantStock(
      product.variants,
      variantId,
      -qty,
      Boolean(product.track_inventory && !product.allow_backorder)
    );

    const prevAvailable = product.available_quantity;
    const nextAvailable = Math.max(0, prevAvailable - qty);
    const prevReserved = product.reserved_quantity || 0;
    const nextReserved = prevReserved + qty;
    const stockStatus = deriveStockStatus(product.track_inventory, nextAvailable, product.low_stock_threshold);

    await product.update({
      available_quantity: nextAvailable,
      reserved_quantity: nextReserved,
      stock_status: stockStatus,
      ...(variantUpdate.matched ? { variants: variantUpdate.updatedVariants } : {}),
      updatedAt: new Date(),
    }, { transaction });

    await ProductInventoryMovement.create({
      product_id: product.id,
      business_id: product.business_id,
      previous_quantity: prevAvailable,
      new_quantity: nextAvailable,
      adjustment_quantity: -qty,
      reason: 'reservation',
      performed_by: performedBy,
      order_id: orderId ? String(orderId) : null,
      notes: `Reserved ${qty} units for Order #${orderId}${variantId ? ` (variant ${variantId})` : ''}`,
      timestamp: new Date(),
    }, { transaction });

    if (ownsTx) await transaction.commit();
    return { success: true, availableQuantity: nextAvailable, reservedQuantity: nextReserved };
  } catch (err) {
    if (ownsTx) await transaction.rollback();
    throw err;
  }
};

export const commitReservedStock = async (
  productId,
  quantity,
  orderId,
  performedBy = 'Payment Gateway',
  options = {}
) => {
  const { transaction: externalTx = null } = options || {};
  const ownsTx = !externalTx;
  const transaction = externalTx || (await sequelize.transaction());
  try {
    const product = await BusinessProduct.findOne({
      where: { id: productId, is_deleted: false },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!product) {
      if (ownsTx) await transaction.rollback();
      throw new Error(`Product #${productId} not found.`);
    }

    const qty = parseInt(quantity, 10);
    const prevReserved = product.reserved_quantity || 0;
    const nextReserved = Math.max(0, prevReserved - qty);

    await product.update({
      reserved_quantity: nextReserved,
      updatedAt: new Date(),
    }, { transaction });

    await ProductInventoryMovement.create({
      product_id: product.id,
      business_id: product.business_id,
      previous_quantity: product.available_quantity,
      new_quantity: product.available_quantity,
      adjustment_quantity: 0,
      reason: 'order_fulfilled',
      performed_by: performedBy,
      order_id: orderId ? String(orderId) : null,
      notes: `Order #${orderId} completed. Reserved stock fulfilled.`,
      timestamp: new Date(),
    }, { transaction });

    if (ownsTx) await transaction.commit();
    return { success: true, reservedQuantity: nextReserved };
  } catch (err) {
    if (ownsTx) await transaction.rollback();
    throw err;
  }
};

export const releaseReservedStock = async (
  productId,
  quantity,
  orderId,
  reason = 'payment_failed',
  performedBy = 'System',
  options = {}
) => {
  const { transaction: externalTx = null, variantId = null } = options || {};
  const ownsTx = !externalTx;
  const transaction = externalTx || (await sequelize.transaction());
  try {
    const product = await BusinessProduct.findOne({
      where: { id: productId, is_deleted: false },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!product) {
      if (ownsTx) await transaction.rollback();
      throw new Error(`Product #${productId} not found.`);
    }

    const qty = parseInt(quantity, 10);
    const prevAvailable = product.available_quantity;
    const nextAvailable = prevAvailable + qty;
    const prevReserved = product.reserved_quantity || 0;
    const nextReserved = Math.max(0, prevReserved - qty);
    const stockStatus = deriveStockStatus(product.track_inventory, nextAvailable, product.low_stock_threshold);
    const variantUpdate = adjustVariantStock(product.variants, variantId, qty, false);

    await product.update({
      available_quantity: nextAvailable,
      reserved_quantity: nextReserved,
      stock_status: stockStatus,
      ...(variantUpdate.matched ? { variants: variantUpdate.updatedVariants } : {}),
      updatedAt: new Date(),
    }, { transaction });

    await ProductInventoryMovement.create({
      product_id: product.id,
      business_id: product.business_id,
      previous_quantity: prevAvailable,
      new_quantity: nextAvailable,
      adjustment_quantity: qty,
      reason: reason,
      performed_by: performedBy,
      order_id: orderId ? String(orderId) : null,
      notes: `Released ${qty} units back to stock for Order #${orderId} (${reason})`,
      timestamp: new Date(),
    }, { transaction });

    if (ownsTx) await transaction.commit();
    return { success: true, availableQuantity: nextAvailable, reservedQuantity: nextReserved };
  } catch (err) {
    if (ownsTx) await transaction.rollback();
    throw err;
  }
};

export const restoreStockOnReturn = async (
  productId,
  quantity,
  orderId,
  notes = 'Customer Return Restock',
  performedBy = 'Merchant',
  options = {}
) => {
  const { transaction: externalTx = null, variantId = null } = options || {};
  const ownsTx = !externalTx;
  const transaction = externalTx || (await sequelize.transaction());
  try {
    const product = await BusinessProduct.findOne({
      where: { id: productId, is_deleted: false },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!product) {
      if (ownsTx) await transaction.rollback();
      throw new Error(`Product #${productId} not found.`);
    }

    const qty = parseInt(quantity, 10);
    const prevAvailable = product.available_quantity;
    const nextAvailable = prevAvailable + qty;
    const stockStatus = deriveStockStatus(product.track_inventory, nextAvailable, product.low_stock_threshold);
    const variantUpdate = adjustVariantStock(product.variants, variantId, qty, false);

    await product.update({
      available_quantity: nextAvailable,
      stock_status: stockStatus,
      ...(variantUpdate.matched ? { variants: variantUpdate.updatedVariants } : {}),
      updatedAt: new Date(),
    }, { transaction });

    await ProductInventoryMovement.create({
      product_id: product.id,
      business_id: product.business_id,
      previous_quantity: prevAvailable,
      new_quantity: nextAvailable,
      adjustment_quantity: qty,
      reason: 'customer_return',
      performed_by: performedBy,
      order_id: orderId ? String(orderId) : null,
      notes: notes,
      timestamp: new Date(),
    }, { transaction });

    if (ownsTx) await transaction.commit();
    return { success: true, availableQuantity: nextAvailable };
  } catch (err) {
    if (ownsTx) await transaction.rollback();
    throw err;
  }
};

const computeAdjustedPricingState = (product, patch = {}) => {
  const currentMrp = parseFloat(product.mrp) || 0;
  const currentSp = parseFloat(product.selling_price) || 0;
  const currentCp = product.cost_price != null ? parseFloat(product.cost_price) : null;
  const currentMsp = product.min_selling_price != null ? parseFloat(product.min_selling_price) : null;

  const percentAdj = patch.percent_adjustment ?? patch.percent_change ?? patch.percentChange;
  const hasPercentAdj = percentAdj !== undefined && percentAdj !== null && !isNaN(parseFloat(percentAdj)) && parseFloat(percentAdj) !== 0;
  const pctFactor = hasPercentAdj ? 1 + (parseFloat(percentAdj) / 100) : 1;

  let nextSp = patch.selling_price !== undefined && patch.selling_price !== null && patch.selling_price !== ''
    ? parseFloat(patch.selling_price)
    : (hasPercentAdj ? round2Price(Math.max(0, currentSp * pctFactor)) : currentSp);

  if (isNaN(nextSp) || nextSp < 0) nextSp = currentSp;
  nextSp = round2Price(nextSp);

  let nextMrp = patch.mrp !== undefined && patch.mrp !== null && patch.mrp !== ''
    ? parseFloat(patch.mrp)
    : (hasPercentAdj && currentMrp > 0 ? round2Price(Math.max(currentMrp * pctFactor, nextSp)) : currentMrp);

  if (isNaN(nextMrp) || nextMrp <= 0) nextMrp = nextSp;
  if (patch.mrp !== undefined && patch.mrp !== null && patch.mrp !== '' && patch.selling_price !== undefined && nextSp > nextMrp) {
    throw new Error(`Selling price (${nextSp}) cannot exceed MRP (${nextMrp}).`);
  }
  if (nextSp > nextMrp) {
    nextMrp = nextSp;
  }
  nextMrp = round2Price(nextMrp);

  const nextCp = patch.cost_price !== undefined
    ? (patch.cost_price === null || patch.cost_price === '' ? null : round2Price(Math.max(0, parseFloat(patch.cost_price) || 0)))
    : currentCp;

  const nextMsp = patch.min_selling_price !== undefined
    ? (patch.min_selling_price === null || patch.min_selling_price === '' ? null : round2Price(Math.max(0, parseFloat(patch.min_selling_price) || 0)))
    : currentMsp;

  if (nextMsp !== null && !isNaN(nextMsp) && nextSp < nextMsp) {
    if (patch.respect_min_price) {
      nextSp = nextMsp;
      if (nextSp > nextMrp) nextMrp = nextSp;
    } else {
      throw new Error(`Selling price (${nextSp}) cannot be below Minimum Selling Price (${nextMsp}) for "${product.name}".`);
    }
  }

  const nextGst = patch.gst_slab !== undefined && patch.gst_slab !== null && patch.gst_slab !== ''
    ? round2Price(Math.max(0, parseFloat(patch.gst_slab) || 0))
    : parseFloat(product.gst_slab || 0);

  const nextTaxInc = patch.tax_inclusive !== undefined
    ? Boolean(patch.tax_inclusive)
    : product.tax_inclusive !== false;

  const nextHsn = patch.hsn_code !== undefined
    ? (String(patch.hsn_code || '').trim() || null)
    : product.hsn_code;

  const existingVariants = Array.isArray(product.variants) ? [...product.variants] : [];
  let nextVariants = existingVariants;

  if (Array.isArray(patch.variants)) {
    const existingById = new Map(existingVariants.map((v) => [String(v?.id || ''), v]));
    const existingBySku = new Map(existingVariants.map((v) => [String(v?.sku || '').toLowerCase(), v]));
    const seenSkus = new Set();

    nextVariants = patch.variants.map((rawVar, idx) => {
      const baseExisting = existingById.get(String(rawVar.id || ''))
        || existingBySku.get(String(rawVar.sku || '').toLowerCase())
        || {};
      const vSku = rawVar.sku ? String(rawVar.sku).trim() : (baseExisting.sku || `${product.sku}-V${idx + 1}`);
      if (seenSkus.has(vSku.toLowerCase())) {
        throw new Error(`Duplicate variant SKU detected: "${vSku}".`);
      }
      seenSkus.add(vSku.toLowerCase());

      const vSpRaw = rawVar.selling_price ?? rawVar.sellingPrice ?? baseExisting.selling_price ?? nextSp;
      const vSp = round2Price(Math.max(0, parseFloat(vSpRaw) || 0));
      const explicitVMrp = rawVar.mrp !== undefined && rawVar.mrp !== null && rawVar.mrp !== ''
        ? parseFloat(rawVar.mrp)
        : (baseExisting.mrp != null ? parseFloat(baseExisting.mrp) : NaN);
      let vMrp = !isNaN(explicitVMrp) && explicitVMrp > 0 ? round2Price(explicitVMrp) : Math.max(nextMrp, vSp);
      if (rawVar.mrp !== undefined && rawVar.mrp !== null && rawVar.mrp !== '' && vSp > vMrp) {
        throw new Error(`Variant "${rawVar.value || baseExisting.value || vSku}" selling price (${vSp}) cannot exceed MRP (${vMrp}).`);
      }
      if (vSp > vMrp) vMrp = vSp;

      const vCpRaw = rawVar.cost_price ?? rawVar.costPrice;
      const vCp = vCpRaw !== undefined
        ? (vCpRaw === null || vCpRaw === '' ? null : round2Price(Math.max(0, parseFloat(vCpRaw) || 0)))
        : (baseExisting.cost_price ?? nextCp);

      const vStock = rawVar.stock !== undefined
        ? Math.max(0, parseInt(rawVar.stock, 10) || 0)
        : Math.max(0, parseInt(baseExisting.stock ?? 0, 10) || 0);

      return {
        id: rawVar.id || baseExisting.id || `var-${Date.now()}-${idx}`,
        name: rawVar.name ?? baseExisting.name ?? '',
        value: rawVar.value ?? baseExisting.value ?? '',
        sku: vSku,
        image: rawVar.image !== undefined ? rawVar.image : (baseExisting.image || null),
        mrp: round2Price(vMrp),
        selling_price: vSp,
        cost_price: vCp,
        stock: vStock,
        barcode: rawVar.barcode !== undefined ? rawVar.barcode : (baseExisting.barcode || null),
        status: rawVar.status || baseExisting.status || 'active',
        attributes: rawVar.attributes && typeof rawVar.attributes === 'object'
          ? rawVar.attributes
          : (baseExisting.attributes || {}),
      };
    });
  } else if (existingVariants.length > 0 && (patch.sync_variants || hasPercentAdj)) {
    nextVariants = existingVariants.map((v) => {
      const oldVarSp = parseFloat(v.selling_price ?? v.sellingPrice ?? currentSp) || currentSp;
      const oldVarMrp = parseFloat(v.mrp ?? currentMrp) || oldVarSp;
      let vSp = patch.sync_variants
        ? nextSp
        : round2Price(Math.max(0, oldVarSp * pctFactor));
      if (nextMsp !== null && !isNaN(nextMsp) && vSp < nextMsp && patch.respect_min_price) {
        vSp = nextMsp;
      }
      let vMrp = patch.sync_variants
        ? nextMrp
        : round2Price(Math.max(oldVarMrp * pctFactor, vSp));
      if (vSp > vMrp) vMrp = vSp;
      return {
        ...v,
        mrp: round2Price(vMrp),
        selling_price: round2Price(vSp),
        cost_price: nextCp !== null && patch.sync_variants ? nextCp : (v.cost_price ?? null),
      };
    });
  }

  const nextBulkPricing = patch.bulk_pricing !== undefined
    ? sanitizeBulkPricingTiers(patch.bulk_pricing, nextSp)
    : sanitizeBulkPricingTiers(product.bulk_pricing || [], nextSp);

  const discountMeta = computeDiscountSummary(nextMrp, nextSp);
  const profitMargin = calculateProfitMargin(nextSp, nextCp);

  return {
    mrp: nextMrp,
    selling_price: nextSp,
    cost_price: nextCp,
    min_selling_price: nextMsp,
    gst_slab: nextGst,
    tax_inclusive: nextTaxInc,
    hsn_code: nextHsn,
    discount_type: discountMeta.discount_type,
    discount_value: discountMeta.discount_value,
    profit_margin: profitMargin,
    bulk_pricing: nextBulkPricing,
    has_variants: nextVariants.length > 0 ? true : Boolean(product.has_variants),
    variants: nextVariants,
  };
};

/**
 * Enterprise atomic rate & price management update for a single product
 * (base MRP/selling/cost/floor rate, GST, bulk quantity slabs, and variant rate matrix).
 */
export const updateProductPricing = async (id, rawPricing = {}, userId = null) => {
  const transaction = await sequelize.transaction();
  try {
    const product = await BusinessProduct.findOne({
      where: { id, is_deleted: false },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!product) {
      await transaction.rollback();
      return null;
    }

    const updates = computeAdjustedPricingState(product, rawPricing);
    await product.update({
      ...updates,
      updated_by: userId || null,
      updatedAt: new Date(),
    }, { transaction });

    await transaction.commit();
    invalidateSearchQueryCache().catch(() => {});
    return await getProductById(id);
  } catch (err) {
    await transaction.rollback();
    throw err;
  }
};

/**
 * Bulk action on products (publish, unpublish, archive, delete, update_category, adjust_stock, adjust_price)
 */
export const bulkUpdateStatus = async (productIds = [], action, extraData = {}, userId, isGlobalAdmin = false) => {
  if (!productIds.length) return { updated: 0 };

  // Security: Check tenant ownership of all productIds unless admin
  if (!isGlobalAdmin) {
    const products = await BusinessProduct.findAll({
      where: { id: { [Op.in]: productIds }, is_deleted: false },
      attributes: ['id', 'business_id'],
    });

    if (products.length !== productIds.length) {
      throw new Error('UNAUTHORIZED_PRODUCTS: Some products do not exist or are not accessible.');
    }

    const businessIds = [...new Set(products.map(p => p.business_id))];
    const userBusinesses = await BusinessProfile.findAll({
      where: { id: { [Op.in]: businessIds }, userId, is_deleted: false },
      attributes: ['id'],
    });
    const ownedIds = new Set(userBusinesses.map(b => b.id.toString()));

    const unauthorized = products.filter(p => !ownedIds.has(p.business_id.toString()));
    if (unauthorized.length > 0) {
      throw new Error('UNAUTHORIZED_PRODUCTS: One or more selected products do not belong to your business.');
    }
  }

  if (action === 'adjust_price') {
    const transaction = await sequelize.transaction();
    try {
      const targetProducts = await BusinessProduct.findAll({
        where: { id: { [Op.in]: productIds }, is_deleted: false },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      let updatedCount = 0;
      for (const prod of targetProducts) {
        const priceUpdates = computeAdjustedPricingState(prod, extraData || {});
        await prod.update({
          ...priceUpdates,
          updated_by: userId || null,
          updatedAt: new Date(),
        }, { transaction });
        updatedCount += 1;
      }
      await transaction.commit();
      invalidateSearchQueryCache().catch(() => {});
      return { updated: updatedCount };
    } catch (err) {
      await transaction.rollback();
      throw err;
    }
  }

  const updates = { updatedAt: new Date(), updated_by: userId || null };

  if (action === 'publish') {
    updates.status = 'active';
  } else if (action === 'unpublish') {
    updates.status = 'draft';
  } else if (action === 'pause') {
    updates.status = 'paused';
  } else if (action === 'resume') {
    updates.status = 'active';
  } else if (action === 'archive') {
    updates.status = 'archived';
  } else if (action === 'delete') {
    updates.is_deleted = true;
    updates.deletedRemarks = extraData.reason || 'Bulk deleted by business owner';
  } else if (action === 'update_category' && extraData.category_id) {
    updates.category_id = extraData.category_id;
    if (extraData.category_name) updates.category_name = extraData.category_name;
  } else if (action === 'adjust_stock' && extraData.available_quantity !== undefined) {
    const qty = Math.max(0, parseInt(extraData.available_quantity, 10) || 0);
    updates.available_quantity = qty;
    updates.stock_status = qty <= 0 ? 'out_of_stock' : (qty <= 5 ? 'low_stock' : 'in_stock');
  }

  const [affectedCount] = await BusinessProduct.update(updates, {
    where: {
      id: { [Op.in]: productIds },
      is_deleted: false,
    },
  });

  invalidateSearchQueryCache().catch(() => {});
  return { updated: affectedCount };
};

/**
 * Soft delete product
 */
export const softDeleteProduct = async (id, reason, userId) => {
  const product = await BusinessProduct.findOne({ where: { id, is_deleted: false } });
  if (!product) return null;

  const updated = await product.update({
    is_deleted: true,
    status: 'archived',
    deletedRemarks: reason || 'Deleted by business owner',
    updated_by: userId || null,
    updatedAt: new Date(),
  });
  invalidateSearchQueryCache().catch(() => {});
  return updated;
};

/**
 * PUBLIC storefront endpoint for Residents/Customers
 * CRITICAL SECURITY REQUIREMENT:
 * 1. Never expose cost_price or profit_margin to customers!
 * 2. Sanitize nested variants so cost_price is never leaked!
 * 3. Only return active, approved, non-deleted products.
 */
const PUBLIC_PRODUCT_ATTRIBUTES = [
  'id', 'business_id', 'name', 'brand', 'category_id', 'category_name',
  'subcategory_id', 'subcategory_name', 'product_type', 'sku',
  'short_description', 'detailed_description', 'tags', 'search_keywords', 'unit',
  'primary_image', 'images', 'video_url', 'attributes',
  'mrp', 'selling_price', 'discount_type', 'discount_value',
  'gst_slab', 'tax_inclusive', 'track_inventory', 'available_quantity',
  'low_stock_threshold', 'stock_status', 'allow_backorder', 'has_variants', 'variants',
  'home_delivery', 'store_pickup', 'delivery_charge', 'free_delivery_above',
  'min_order_quantity', 'max_order_quantity', 'prep_time_minutes', 'delivery_time_minutes',
  'packaging_charge', 'cash_on_delivery', 'delivery_coverage',
  'barcode', 'batch_number', 'mfg_date', 'expiry_date', 'shelf_life', 'storage_instructions',
  'country_of_origin', 'fssai_license',
  'bulk_pricing', 'is_featured', 'is_bestseller',
  'is_returnable', 'return_window_days', 'replacement_policy', 'warranty_details',
  'care_instructions', 'status', 'approval_status', 'created_at',
];

const toBoolQuery = (val) => val === true || val === 'true' || val === '1' || val === 1;

const getEffectiveProductDisplayPrice = (plain) => {
  const selling = Number(plain?.selling_price || 0);
  const offer = plain?.offer_price != null ? Number(plain.offer_price) : null;
  if (offer != null && Number.isFinite(offer) && offer > 0 && offer < selling) {
    return offer;
  }
  return selling;
};

const getEffectiveProductStrikePrice = (plain) => {
  const effective = getEffectiveProductDisplayPrice(plain);
  const mrp = Number(plain?.mrp || 0);
  const selling = Number(plain?.selling_price || 0);
  const highest = Math.max(mrp, selling);
  return highest > effective ? highest : null;
};

const getProductDiscountPercent = (plain) => {
  const effective = getEffectiveProductDisplayPrice(plain);
  const strike = getEffectiveProductStrikePrice(plain);
  if (!strike || strike <= 0 || effective >= strike) return 0;
  return Math.round(((strike - effective) / strike) * 100);
};

const extractDietaryType = (plain) => {
  const attrs = plain?.attributes && typeof plain.attributes === 'object' ? plain.attributes : {};
  const candidateKeys = ['dietary', 'diet_type', 'food_type', 'veg_non_veg', 'preference', 'is_veg'];
  for (const k of candidateKeys) {
    const raw = attrs[k] ?? attrs[k.toUpperCase()];
    if (raw == null) continue;
    if (raw === true) return 'veg';
    if (raw === false) return 'non_veg';
    const text = String(raw).trim().toLowerCase();
    if (!text) continue;
    if (text.includes('non-veg') || text.includes('non_veg') || text.includes('non veg') || text === 'egg') {
      return 'non_veg';
    }
    if (text.includes('veg')) return 'veg';
  }
  const tags = Array.isArray(plain?.tags) ? plain.tags.map((t) => String(t).toLowerCase()) : [];
  if (tags.some((t) => t === 'non-veg' || t === 'non_veg' || t === 'nonveg')) return 'non_veg';
  if (tags.some((t) => t === 'veg' || t === 'vegetarian')) return 'veg';
  return null;
};

const isProductInStock = (plain) =>
  plain?.track_inventory === false ||
  plain?.allow_backorder === true ||
  plain?.stock_status === 'in_stock' ||
  plain?.stock_status === 'low_stock' ||
  Number(plain?.available_quantity || 0) > 0;

const parseJsonArraySafe = (raw) => {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
};

const getLowestBulkTierPrice = (plain) => {
  const tiers = parseJsonArraySafe(plain?.bulk_pricing);
  if (tiers.length === 0) return null;
  const base = getEffectiveProductDisplayPrice(plain);
  let lowest = null;
  for (const tier of tiers) {
    if (!tier || typeof tier !== 'object') continue;
    const fixed = Number(tier.fixed_price ?? tier.fixedPrice ?? 0);
    const pct = Number(tier.discount_percent ?? tier.discountPercent ?? 0);
    let candidate = null;
    if (Number.isFinite(fixed) && fixed > 0) {
      candidate = fixed;
    } else if (Number.isFinite(pct) && pct > 0 && base > 0) {
      candidate = Number((base * (1 - pct / 100)).toFixed(2));
    }
    if (candidate != null && candidate > 0 && candidate < base && (lowest == null || candidate < lowest)) {
      lowest = candidate;
    }
  }
  return lowest;
};

const matchesPublicStoreSearch = (plain, searchQuery) => {
  const tokens = String(searchQuery || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return { matched: true, score: 0 };

  const tags = parseJsonArraySafe(plain.tags).join(' ');
  const keywords = parseJsonArraySafe(plain.search_keywords).join(' ');
  const attrs =
    plain.attributes && typeof plain.attributes === 'object'
      ? Object.entries(plain.attributes)
          .map(([k, v]) => `${k} ${v}`)
          .join(' ')
      : '';
  const variantText = Array.isArray(plain.variants)
    ? plain.variants.map((v) => `${v?.name || ''} ${v?.value || ''} ${v?.sku || ''}`).join(' ')
    : '';

  const nameLower = String(plain.name || '').toLowerCase();
  const brandLower = String(plain.brand || '').toLowerCase();
  const haystack = [
    nameLower,
    brandLower,
    String(plain.category_name || '').toLowerCase(),
    String(plain.subcategory_name || '').toLowerCase(),
    String(plain.sku || '').toLowerCase(),
    String(plain.short_description || '').toLowerCase(),
    String(plain.detailed_description || '').toLowerCase(),
    tags.toLowerCase(),
    keywords.toLowerCase(),
    attrs.toLowerCase(),
    variantText.toLowerCase(),
  ].join(' ');

  if (!tokens.every((tok) => haystack.includes(tok))) {
    return { matched: false, score: 0 };
  }

  let score = 10;
  const fullPhrase = tokens.join(' ');
  if (nameLower === fullPhrase) score += 100;
  else if (nameLower.startsWith(fullPhrase)) score += 60;
  else if (nameLower.includes(fullPhrase)) score += 35;
  if (brandLower.includes(fullPhrase)) score += 25;
  if (plain.is_featured) score += 5;
  if (plain.is_bestseller) score += 4;
  return { matched: true, score };
};

const formatPublicStoreOffers = (campaigns = []) =>
  campaigns.map((camp) => {
    const groups = Array.isArray(camp.discount_groups) ? camp.discount_groups : [];
    const primaryGroup = groups[0] || {};
    const discountType =
      String(primaryGroup.discount_type || camp.discount_type || '').toLowerCase() === 'flat'
        ? 'flat'
        : 'percentage';
    const discountValue = Number(primaryGroup.discount_value ?? camp.discount_percent ?? 0);
    return {
      id: Number(camp.id),
      business_id: Number(camp.business_id),
      title: camp.title,
      description: camp.description || null,
      application_mode: camp.application_mode || 'AUTO',
      promo_code: camp.promo_code || null,
      campaign_scope: camp.campaign_scope || 'ENTIRE_STORE',
      discount_type: discountType,
      discount_percent: discountType === 'percentage' ? discountValue : null,
      discount_value: discountValue,
      discount: camp.discount || camp.banner_badge || null,
      banner_badge:
        camp.banner_badge ||
        (discountType === 'flat' ? `₹${Math.round(discountValue)} OFF` : `${Math.round(discountValue)}% OFF`),
      min_order_amount: Number(camp.min_order_amount || primaryGroup.min_order_amount || 0),
      max_discount_amount: camp.max_discount_amount != null ? Number(camp.max_discount_amount) : null,
      valid_from: camp.valid_from || null,
      valid_to: camp.valid_to || null,
      stackable: Boolean(camp.stackable),
      is_active: true,
    };
  });

const buildStoreCatalogFacets = (catalog = []) => {
  const categoryMap = new Map();
  const subcategoryMap = new Map();
  const brandMap = new Map();
  const counts = {
    all: catalog.length,
    physical: 0,
    service: 0,
    digital: 0,
    in_stock: 0,
    on_offer: 0,
    featured: 0,
    bestseller: 0,
    deliverable: 0,
    veg: 0,
    non_veg: 0,
  };
  let minPrice = null;
  let maxPrice = null;
  let maxFreeDeliveryAbove = null;

  for (const item of catalog) {
    const pType = String(item.product_type || 'Physical').trim().toLowerCase();
    if (pType === 'service') counts.service += 1;
    else if (pType === 'digital') counts.digital += 1;
    else counts.physical += 1;

    if (isProductInStock(item)) counts.in_stock += 1;
    if (item.has_active_offer || getProductDiscountPercent(item) > 0) counts.on_offer += 1;
    if (item.is_featured) counts.featured += 1;
    if (item.is_bestseller) counts.bestseller += 1;
    if (item.is_deliverable !== false) counts.deliverable += 1;
    if (item.dietary_type === 'veg') counts.veg += 1;
    else if (item.dietary_type === 'non_veg') counts.non_veg += 1;

    const effPrice = getEffectiveProductDisplayPrice(item);
    if (Number.isFinite(effPrice) && effPrice > 0) {
      if (minPrice == null || effPrice < minPrice) minPrice = effPrice;
      if (maxPrice == null || effPrice > maxPrice) maxPrice = effPrice;
    }

    const freeAbove = item.free_delivery_above != null ? Number(item.free_delivery_above) : null;
    if (freeAbove != null && Number.isFinite(freeAbove) && freeAbove > 0) {
      if (maxFreeDeliveryAbove == null || freeAbove > maxFreeDeliveryAbove) {
        maxFreeDeliveryAbove = freeAbove;
      }
    }

    const catName = String(item.category_name || '').trim();
    if (catName) {
      const catKey = `${item.category_id ?? 0}::${catName.toLowerCase()}`;
      const existing = categoryMap.get(catKey) || {
        id: item.category_id != null ? Number(item.category_id) : null,
        name: catName,
        count: 0,
        product_types: new Set(),
      };
      existing.count += 1;
      existing.product_types.add(pType);
      categoryMap.set(catKey, existing);
    }

    const subName = String(item.subcategory_name || '').trim();
    if (subName) {
      const subKey = `${item.subcategory_id ?? 0}::${subName.toLowerCase()}`;
      const existing = subcategoryMap.get(subKey) || {
        id: item.subcategory_id != null ? Number(item.subcategory_id) : null,
        name: subName,
        category_id: item.category_id != null ? Number(item.category_id) : null,
        count: 0,
        product_types: new Set(),
      };
      existing.count += 1;
      existing.product_types.add(pType);
      subcategoryMap.set(subKey, existing);
    }

    const brandName = String(item.brand || '').trim();
    if (brandName) {
      const bKey = brandName.toLowerCase();
      const existing = brandMap.get(bKey) || { name: brandName, count: 0 };
      existing.count += 1;
      brandMap.set(bKey, existing);
    }
  }

  return {
    counts,
    categories: Array.from(categoryMap.values())
      .map((c) => ({ ...c, product_types: Array.from(c.product_types) }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    subcategories: Array.from(subcategoryMap.values())
      .map((s) => ({ ...s, product_types: Array.from(s.product_types) }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    brands: Array.from(brandMap.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    product_types: [
      { key: 'Physical', count: counts.physical },
      { key: 'Service', count: counts.service },
      { key: 'Digital', count: counts.digital },
    ].filter((t) => t.count > 0),
    price_range: {
      min: minPrice ?? 0,
      max: maxPrice ?? 0,
    },
    max_free_delivery_above: maxFreeDeliveryAbove,
  };
};

const attachActiveOfferToProductPlain = (plain, activeCampaigns = []) => {
  const offerMatch = businessOfferService.evaluateProductAutoOffer(plain, activeCampaigns);
  if (offerMatch) {
    plain.active_offer = offerMatch;
    plain.offer_price = offerMatch.effective_price;
    plain.offer_discount_amount = offerMatch.discount_amount;
    plain.offer_badge = offerMatch.badge;
    plain.offer_campaign_id = offerMatch.offer_id;
    plain.has_active_offer = true;
    if (offerMatch.variant_offers && Array.isArray(plain.variants)) {
      plain.variants = plain.variants.map((v) => {
        const vo = v && v.id != null ? offerMatch.variant_offers[String(v.id)] : null;
        return vo
          ? { ...v, active_offer: vo, offer_price: vo.effective_price, offer_badge: vo.badge }
          : v;
      });
    }
  } else {
    plain.active_offer = null;
    plain.offer_price = null;
    plain.offer_discount_amount = 0;
    plain.offer_badge = null;
    plain.offer_campaign_id = null;
    plain.has_active_offer = false;
  }
  plain.effective_price = getEffectiveProductDisplayPrice(plain);
  plain.discount_percent = getProductDiscountPercent(plain);
  plain.lowest_bulk_price = getLowestBulkTierPrice(plain);
  plain.dietary_type = extractDietaryType(plain);
  if (Array.isArray(plain.variants)) {
    plain.variants = plain.variants.map((v) => {
      if (!v || typeof v !== 'object') return v;
      const attrs = resolveVariantAttributes(v);
      return Object.keys(attrs).length > 0 ? { ...v, attributes: attrs } : v;
    });
  }
  const activeVars = Array.isArray(plain.variants)
    ? plain.variants.filter((v) => String(v?.status || 'active').toLowerCase() !== 'inactive')
    : [];
  plain.variant_count = activeVars.length;
  plain.variant_axes = buildVariantAxes(activeVars);
  if (activeVars.length > 0) {
    const prices = activeVars
      .map((v) => Number(v.offer_price ?? v.selling_price ?? v.sellingPrice ?? plain.effective_price))
      .filter((p) => Number.isFinite(p) && p > 0);
    if (prices.length > 0) {
      const minV = Math.min(...prices);
      const maxV = Math.max(...prices);
      plain.min_variant_price = minV;
      plain.max_variant_price = maxV;
      plain.has_variable_variant_pricing = maxV > minV;
    }
  }
  return plain;
};

const sanitizePublicProductMedia = (plain) => {
  let rawImages = plain.images;
  if (typeof rawImages === 'string') {
    try {
      rawImages = JSON.parse(rawImages);
    } catch {
      rawImages = rawImages.trim() ? [rawImages.trim()] : [];
    }
  }
  const cleanImages = Array.isArray(rawImages)
    ? rawImages
        .map((u) => String(u ?? '').trim())
        .filter((u) => u && !isEphemeralMediaUrl(u))
    : [];
  const rawPrimary = plain.primary_image != null ? String(plain.primary_image).trim() : '';
  const cleanPrimary = rawPrimary && !isEphemeralMediaUrl(rawPrimary)
    ? rawPrimary
    : (cleanImages[0] || null);
  const rawVideo = plain.video_url != null ? String(plain.video_url).trim() : '';
  plain.primary_image = cleanPrimary;
  plain.images = cleanImages;
  plain.video_url = rawVideo && !isEphemeralMediaUrl(rawVideo) ? rawVideo : null;
  return plain;
};

const sanitizePublicProduct = (productInstance, shopEval, queryLoc, activeCampaigns = []) => {
  const plain = productInstance.toJSON ? productInstance.toJSON() : { ...productInstance.dataValues };
  delete plain.cost_price;
  delete plain.costPrice;
  delete plain.profit_margin;
  delete plain.store_warehouse;
  if (Array.isArray(plain.variants)) {
    plain.variants = plain.variants.map((v) => {
      const { cost_price, costPrice, ...publicVariant } = v || {};
      return publicVariant;
    });
  }
  sanitizePublicProductMedia(plain);
  attachActiveOfferToProductPlain(plain, activeCampaigns);
  if (queryLoc && queryLoc.hasLocationFilter) {
    const eligibility = businessCoverageService.checkProductDeliveryEligibility(plain, shopEval, queryLoc);
    Object.assign(plain, eligibility);
  }
  return plain;
};

const filterStoreCatalogItems = (catalog = [], query = {}) => {
  const searchQuery = String(query.search ?? query.q ?? '').trim();
  const rawType = String(query.product_type ?? query.productType ?? '').trim().toLowerCase();
  const catId = query.category_id != null && query.category_id !== '' ? Number(query.category_id) : null;
  const subId = query.subcategory_id != null && query.subcategory_id !== '' ? Number(query.subcategory_id) : null;
  const subName = String(query.subcategory_name ?? query.subcategoryName ?? '').trim().toLowerCase();
  const brandFilter = String(query.brand ?? '').trim();
  const allowedBrands = brandFilter
    ? new Set(brandFilter.split(',').map((b) => b.trim().toLowerCase()).filter(Boolean))
    : null;
  const stockStatusFilter = String(query.stock_status ?? '').trim().toLowerCase();
  const inStockOnly = toBoolQuery(query.in_stock_only) || toBoolQuery(query.inStockOnly);
  const onOfferOnly = toBoolQuery(query.on_offer) || toBoolQuery(query.has_offer);
  const featuredOnly = toBoolQuery(query.featured) || toBoolQuery(query.is_featured);
  const bestsellerOnly = toBoolQuery(query.bestseller) || toBoolQuery(query.is_bestseller);
  const homeDeliveryOnly = toBoolQuery(query.home_delivery);
  const storePickupOnly = toBoolQuery(query.store_pickup);
  const codOnly = toBoolQuery(query.cod) || toBoolQuery(query.cash_on_delivery);
  const rawDietary = String(query.dietary ?? '').trim().toLowerCase().replace('-', '_');
  const minPrice = query.min_price != null && query.min_price !== '' ? Number(query.min_price) : null;
  const maxPrice = query.max_price != null && query.max_price !== '' ? Number(query.max_price) : null;
  const filterUndeliverable = toBoolQuery(query.filter_undeliverable);

  const out = [];
  for (const rawItem of catalog) {
    const item = { ...rawItem };
    const pType = String(item.product_type || 'Physical').trim().toLowerCase();
    if (rawType && rawType !== 'all') {
      if (rawType === 'products' || rawType === 'goods' || rawType === 'retail') {
        if (pType === 'service') continue;
      } else if (rawType === 'services' || rawType === 'service') {
        if (pType !== 'service') continue;
      } else if (pType !== rawType) {
        continue;
      }
    }

    if (catId != null && Number.isFinite(catId) && Number(item.category_id) !== catId) continue;
    if (subId != null && Number.isFinite(subId) && Number(item.subcategory_id) !== subId) continue;
    if (subName && String(item.subcategory_name || '').trim().toLowerCase() !== subName) continue;
    if (allowedBrands && !allowedBrands.has(String(item.brand || '').trim().toLowerCase())) continue;

    if (inStockOnly && !isProductInStock(item)) continue;
    if (stockStatusFilter && stockStatusFilter !== 'all' && String(item.stock_status || '').toLowerCase() !== stockStatusFilter) {
      continue;
    }
    if (onOfferOnly && !(item.has_active_offer || getProductDiscountPercent(item) > 0)) continue;
    if (featuredOnly && !item.is_featured) continue;
    if (bestsellerOnly && !item.is_bestseller) continue;
    if (homeDeliveryOnly && item.home_delivery === false) continue;
    if (storePickupOnly && item.store_pickup === false) continue;
    if (codOnly && item.cash_on_delivery === false) continue;
    if (rawDietary && item.dietary_type !== rawDietary) continue;
    if (filterUndeliverable && item.is_deliverable === false) continue;

    const effPrice = getEffectiveProductDisplayPrice(item);
    if (minPrice != null && Number.isFinite(minPrice) && effPrice < minPrice) continue;
    if (maxPrice != null && Number.isFinite(maxPrice) && effPrice > maxPrice) continue;

    if (searchQuery) {
      const m = matchesPublicStoreSearch(item, searchQuery);
      if (!m.matched) continue;
      item._searchScore = m.score;
    }
    out.push(item);
  }
  return out;
};

const sortStoreCatalogItems = (items = [], sortParam = '', hasSearch = false) => {
  const mode = String(sortParam || (hasSearch ? 'relevance' : 'featured')).trim().toLowerCase();
  const copy = [...items];
  copy.sort((a, b) => {
    if (hasSearch && (mode === 'relevance' || mode === 'featured' || mode === 'recommended')) {
      const sDiff = Number(b._searchScore || 0) - Number(a._searchScore || 0);
      if (sDiff !== 0) return sDiff;
    }

    if (mode === 'price_asc') {
      const pDiff = getEffectiveProductDisplayPrice(a) - getEffectiveProductDisplayPrice(b);
      if (pDiff !== 0) return pDiff;
    } else if (mode === 'price_desc') {
      const pDiff = getEffectiveProductDisplayPrice(b) - getEffectiveProductDisplayPrice(a);
      if (pDiff !== 0) return pDiff;
    } else if (mode === 'discount') {
      const dDiff = getProductDiscountPercent(b) - getProductDiscountPercent(a);
      if (dDiff !== 0) return dDiff;
    } else if (mode === 'bestseller') {
      const bDiff = (b.is_bestseller ? 1 : 0) - (a.is_bestseller ? 1 : 0);
      if (bDiff !== 0) return bDiff;
    } else if (mode === 'newest') {
      const tDiff = new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
      if (tDiff !== 0) return tDiff;
    } else if (mode === 'fastest') {
      const etaA = Number(a.prep_time_minutes || 30) + Number(a.delivery_time_minutes || 60);
      const etaB = Number(b.prep_time_minutes || 30) + Number(b.delivery_time_minutes || 60);
      if (etaA !== etaB) return etaA - etaB;
    }

    const stockA = isProductInStock(a) ? 0 : 1;
    const stockB = isProductInStock(b) ? 0 : 1;
    if (stockA !== stockB) return stockA - stockB;

    const delivA = a.is_deliverable === false ? 1 : 0;
    const delivB = b.is_deliverable === false ? 1 : 0;
    if (delivA !== delivB) return delivA - delivB;

    const featDiff = (b.is_featured ? 1 : 0) - (a.is_featured ? 1 : 0);
    if (featDiff !== 0) return featDiff;

    const bestDiff = (b.is_bestseller ? 1 : 0) - (a.is_bestseller ? 1 : 0);
    if (bestDiff !== 0) return bestDiff;

    const offerDiff = (b.has_active_offer ? 1 : 0) - (a.has_active_offer ? 1 : 0);
    if (offerDiff !== 0) return offerDiff;

    return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
  });

  return copy.map(({ _searchScore, ...clean }) => clean);
};

export const getPublicProductsByBusiness = async (businessId, query = {}) => {
  // Guard: parent shop must be verified, active, and not deleted for public storefront
  const shopCheck = await BusinessProfile.findOne({
    where: {
      id: businessId,
      is_deleted: false,
      is_active: true,
      [Op.or]: [
        { is_verified: true },
        { verification_status: { [Op.in]: ['verified', 'approved'] } },
      ],
    },
    attributes: ['id'],
  });
  if (!shopCheck) return [];

  const where = {
    business_id: businessId,
    status: 'active',
    approval_status: 'approved',
    is_deleted: false,
  };

  const queryLoc = businessCoverageService.parseLocationQuery(query);
  const [products, shop, campaignsMap] = await Promise.all([
    BusinessProduct.findAll({
      where,
      attributes: PUBLIC_PRODUCT_ATTRIBUTES,
      order: [['is_featured', 'DESC'], ['created_at', 'DESC']],
    }),
    queryLoc.hasLocationFilter
      ? BusinessProfile.findOne({
          where: { id: businessId, is_deleted: false },
          include: [
            { model: BusinessCoverageArea, as: 'coverageAreas', where: { is_deleted: false, is_active: true }, required: false },
            { model: SocietyBusinessAccess, as: 'societyAccesses', where: { is_deleted: false }, required: false },
          ],
        })
      : Promise.resolve(null),
    businessOfferService.getActiveEvaluableCampaignsMap([businessId]),
  ]);

  let shopEval = null;
  if (shop) {
    const shopPlain = shop.toJSON();
    shopEval = businessCoverageService.evaluateBusinessMatch(
      shopPlain,
      shopPlain.coverageAreas || [],
      shopPlain.societyAccesses || [],
      queryLoc
    );
  }

  const activeCampaigns = campaignsMap.get(Number(businessId)) || [];
  const baseCatalog = products.map((p) => sanitizePublicProduct(p, shopEval, queryLoc, activeCampaigns));

  const includeMeta = toBoolQuery(query.include_meta) || toBoolQuery(query.include_catalog_meta);
  const hasSearch = Boolean(String(query.search ?? query.q ?? '').trim());
  const filtered = filterStoreCatalogItems(baseCatalog, query);
  const sorted = sortStoreCatalogItems(filtered, query.sort, hasSearch);

  const hasExplicitPage = query.page != null || query.limit != null;
  if (includeMeta) {
    const page = Math.max(1, parseInt(query.page || 1, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(query.limit || 24, 10) || 24));
    const start = (page - 1) * limit;
    const paged = sorted.slice(start, start + limit);

    return {
      items: paged,
      products: paged,
      total: sorted.length,
      page,
      limit,
      total_pages: Math.max(1, Math.ceil(sorted.length / limit)),
      has_more: start + paged.length < sorted.length,
      facets: buildStoreCatalogFacets(baseCatalog),
      store_offers: formatPublicStoreOffers(activeCampaigns),
    };
  }

  if (hasExplicitPage) {
    const page = Math.max(1, parseInt(query.page || 1, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(query.limit || 50, 10) || 50));
    const start = (page - 1) * limit;
    return sorted.slice(start, start + limit);
  }

  return sorted;
};

/**
 * Public geo-synced product discovery across businesses covering the pinned location/radius.
 * Supports SQL geo bounding-box pre-filter, FULLTEXT search, Hinglish & live DB synonyms,
 * bounded Damerau-Levenshtein typo tolerance, weighted relevance ranking & search analytics.
 */
export const getPublicProductsNearby = async (query = {}) => {
  const startedAt = Date.now();
  const queryLoc = businessCoverageService.parseLocationQuery(query);
  const searchTerm = (query.search ?? query.q ?? '').toString().trim();
  const filterUndeliverable =
    query.filter_undeliverable === true || query.filter_undeliverable === 'true';
  const shouldLog =
    Boolean(searchTerm) && query.skip_log !== 'true' && query._skipLog !== true;

  // Check short-TTL Redis query cache when enabled
  let cacheEntryKey = null;
  if (!query._skipCache) {
    const cacheRes = await getCachedSearchPayload('products_nearby', {
      lat: queryLoc.latitude,
      lng: queryLoc.longitude,
      rad: queryLoc.radius_km,
      cid: queryLoc.city_id,
      cname: queryLoc.city_name,
      lid: queryLoc.locality_id,
      lname: queryLoc.locality_name,
      pin: queryLoc.pincode,
      soc: queryLoc.society_id,
      bid: query.business_id,
      catId: query.category_id,
      cat: query.category,
      q: normalizeText(searchTerm),
      open: query.is_open,
      ver: query.is_verified,
      stock: query.in_stock_only,
      freeDel: query.free_delivery,
      minP: query.min_price,
      maxP: query.max_price,
      fUndel: filterUndeliverable,
      sort: query.sort || (searchTerm ? 'relevance' : 'distance'),
      page: query.page || 1,
      limit: query.limit || 60,
    });
    cacheEntryKey = cacheRes.key;
    if (cacheRes.cached) {
      if (shouldLog) {
        logSearchEvent({
          query: searchTerm,
          categoryId: query.category_id ? Number(query.category_id) : null,
          categoryName: query.category || null,
          productResultCount: Number(cacheRes.cached.total || 0),
          matchedViaTypo: Boolean(cacheRes.cached.search_meta?.matched_via_typo),
          didYouMean: cacheRes.cached.search_meta?.did_you_mean || null,
          latencyMs: Date.now() - startedAt,
          locationContext: queryLoc,
          userId: query._viewerUserId || null,
          source: query.source || 'resident_search',
        }).catch(() => {});
      }
      return cacheRes.cached;
    }
  }

  const shopWhere = { is_deleted: false, is_active: true };
  if (query.business_id) {
    const bId = parseInt(query.business_id, 10);
    if (Number.isInteger(bId) && bId > 0) shopWhere.id = bId;
  }
  if (query.is_open !== undefined && query.is_open !== '') {
    shopWhere.is_open = query.is_open === true || query.is_open === 'true' || query.is_open === '1';
  }
  if (query.is_verified !== undefined && query.is_verified !== '') {
    shopWhere.is_verified =
      query.is_verified === true || query.is_verified === 'true' || query.is_verified === '1';
  } else if (
    !query.business_id &&
    query.include_unverified !== true &&
    query.include_unverified !== 'true'
  ) {
    // Public discovery hides unverified/pending/rejected stores unless explicitly filtering a shop
    shopWhere.is_verified = true;
  }
  const geoBBox = buildGeoBoundingBoxWhere(queryLoc);
  if (geoBBox) {
    Object.assign(shopWhere, geoBBox);
  }

  const [candidateShops, categoryMaster, dynamicSynonyms] = await Promise.all([
    BusinessProfile.findAll({
      where: shopWhere,
      include: [
        { model: BusinessCategory, as: 'category', attributes: ['id', 'name', 'icon'], required: false },
        { model: BusinessCoverageArea, as: 'coverageAreas', where: { is_deleted: false, is_active: true }, required: false },
        { model: SocietyBusinessAccess, as: 'societyAccesses', where: { is_deleted: false }, required: false },
      ],
    }),
    BusinessCategory.findAll({
      where: { is_deleted: false },
      attributes: ['id', 'name'],
      raw: true,
    }),
    getDynamicSynonymConfig(),
  ]);

  const matchedShopMap = new Map();
  const matchedBusinesses = [];
  for (const shopInst of candidateShops) {
    const plain = shopInst.toJSON();
    const shopEval = businessCoverageService.evaluateBusinessMatch(
      plain,
      plain.coverageAreas || [],
      plain.societyAccesses || [],
      queryLoc
    );
    if (!shopEval.matched) continue;

    const summary = {
      id: Number(plain.id),
      business_name: plain.businessName,
      businessName: plain.businessName,
      category_id: plain.category_id ?? null,
      category_name: plain.category?.name ?? plain.serviceCategory ?? 'Local Business',
      serviceCategory: plain.serviceCategory ?? plain.category?.name ?? null,
      locality_name: plain.locality_name ?? null,
      city_name: plain.city_name ?? null,
      pincode: plain.pincode ?? null,
      address: plain.address ?? null,
      latitude: plain.latitude != null ? Number(plain.latitude) : null,
      longitude: plain.longitude != null ? Number(plain.longitude) : null,
      default_radius_km: plain.default_radius_km != null ? Number(plain.default_radius_km) : 10.0,
      logo_url: plain.logo_url ?? null,
      is_open: plain.is_open !== undefined ? Boolean(plain.is_open) : true,
      is_verified: Boolean(plain.is_verified),
      distance_km: shopEval.distance_km ?? null,
      distance: shopEval.distance ?? null,
      matched_by: shopEval.matched_by ?? null,
      coverage_areas: plain.coverageAreas || [],
    };
    matchedShopMap.set(Number(plain.id), { summary, shopEval });
    matchedBusinesses.push(summary);
  }

  matchedBusinesses.sort((a, b) => {
    const da = a.distance_km;
    const db = b.distance_km;
    if (da !== null && db !== null && da !== db) return da - db;
    if (da !== null && db === null) return -1;
    if (da === null && db !== null) return 1;
    return Number(b.id) - Number(a.id);
  });

  if (matchedBusinesses.length === 0) {
    const emptyPayload = {
      total: 0,
      page: 1,
      limit: parseInt(query.limit || 50, 10),
      location_context: queryLoc,
      businesses: [],
      items: [],
      products: [],
      search_meta: {
        query: searchTerm || null,
        normalized_query: searchTerm ? normalizeText(searchTerm) : null,
        sort: (query.sort || (searchTerm ? 'relevance' : 'distance')).toString().toLowerCase(),
        did_you_mean: null,
        corrected_query: null,
        matched_via_typo: false,
        expanded_canonical_keys: [],
        latency_ms: Date.now() - startedAt,
      },
    };
    if (shouldLog) {
      logSearchEvent({
        query: searchTerm,
        categoryId: query.category_id ? Number(query.category_id) : null,
        categoryName: query.category || null,
        productResultCount: 0,
        latencyMs: Date.now() - startedAt,
        locationContext: queryLoc,
        userId: query._viewerUserId || null,
        source: query.source || 'resident_search',
      }).catch(() => {});
    }
    return emptyPayload;
  }

  const filterTarget = resolveFilterTarget(
    query.category_id,
    query.category,
    categoryMaster,
    dynamicSynonyms
  );

  const matchedIds = matchedBusinesses.map((b) => b.id);
  const baseProdWhere = {
    business_id: { [Op.in]: matchedIds },
    status: 'active',
    approval_status: 'approved',
    is_deleted: false,
  };

  if (query.in_stock_only === true || query.in_stock_only === 'true') {
    baseProdWhere.stock_status = { [Op.ne]: 'out_of_stock' };
  }
  if (query.free_delivery === true || query.free_delivery === 'true') {
    baseProdWhere.home_delivery = true;
    baseProdWhere.delivery_charge = 0;
  }

  const minPrice =
    query.min_price !== undefined && query.min_price !== '' ? parseFloat(query.min_price) : null;
  const maxPrice =
    query.max_price !== undefined && query.max_price !== '' ? parseFloat(query.max_price) : null;
  if (Number.isFinite(minPrice) || Number.isFinite(maxPrice)) {
    baseProdWhere.selling_price = {};
    if (Number.isFinite(minPrice)) baseProdWhere.selling_price[Op.gte] = minPrice;
    if (Number.isFinite(maxPrice)) baseProdWhere.selling_price[Op.lte] = maxPrice;
  }

  const signals = searchTerm
    ? buildSqlSearchSignals(searchTerm, filterTarget, categoryMaster, dynamicSynonyms)
    : null;

  // SQL FULLTEXT + indexed category + shop-hit + typo-probe prefilter for large catalogs
  const prodWhere = { ...baseProdWhere };
  if (signals && (signals.fulltextBooleanQuery || signals.likeProbes.length > 0)) {
    const shopHitIds = matchedBusinesses
      .filter((b) => scoreBusinessSearch(b, searchTerm, categoryMaster, dynamicSynonyms).matched)
      .map((b) => b.id);

    const orClauses = [];
    if (signals.fulltextBooleanQuery) {
      orClauses.push(
        sequelize.literal(
          `MATCH(name, brand, category_name, subcategory_name, short_description) AGAINST(${sequelize.escape(
            signals.fulltextBooleanQuery
          )} IN BOOLEAN MODE)`
        )
      );
    }
    if (signals.matchedCategoryIds.length > 0) {
      orClauses.push({ category_id: { [Op.in]: signals.matchedCategoryIds } });
    }
    if (shopHitIds.length > 0) {
      orClauses.push({ business_id: { [Op.in]: shopHitIds } });
    }
    for (const ck of signals.matchedCanonicalKeys) {
      orClauses.push({ category_name: { [Op.like]: `%${ck}%` } });
    }
    if (signals.matchedCanonicalKeys.length === 0) {
      for (const probe of signals.likeProbes) {
        if (!probe || probe.length < 3) continue;
        const p = `%${probe}%`;
        orClauses.push(
          { name: { [Op.like]: p } },
          { brand: { [Op.like]: p } },
          { subcategory_name: { [Op.like]: p } },
          { tags: { [Op.like]: p } },
          { search_keywords: { [Op.like]: p } }
        );
      }
    }
    if (orClauses.length > 0) {
      prodWhere[Op.or] = orClauses;
    }
  }

  let products = await BusinessProduct.findAll({
    where: prodWhere,
    attributes: PUBLIC_PRODUCT_ATTRIBUTES,
    order: [['is_bestseller', 'DESC'], ['is_featured', 'DESC'], ['id', 'DESC']],
    limit: 500,
  });

  // Safe fuzzy fallback if strict SQL pre-filter returned 0 items on an extreme typo
  if (products.length === 0 && searchTerm && prodWhere[Op.or]) {
    products = await BusinessProduct.findAll({
      where: baseProdWhere,
      attributes: PUBLIC_PRODUCT_ATTRIBUTES,
      order: [['is_bestseller', 'DESC'], ['is_featured', 'DESC'], ['id', 'DESC']],
      limit: 250,
    });
  }

  const productCountByBiz = {};
  const enriched = [];
  const typoCorrections = {};
  let anyMatchedViaTypo = false;
  const vocabSet = new Set();

  const { aliasToCanonical } = buildEffectiveSynonymDictionaries(dynamicSynonyms);
  for (const cat of categoryMaster) {
    const n = normalizeText(cat.name);
    if (n) vocabSet.add(n);
  }
  for (const aliasWord of Object.keys(aliasToCanonical)) {
    for (const w of aliasWord.split(' ')) {
      if (w.length >= 4) vocabSet.add(w);
    }
  }
  for (const b of matchedBusinesses) {
    for (const w of normalizeText(b.businessName).split(' ')) {
      if (w.length >= 4) vocabSet.add(w);
    }
  }

  const bizIds = [...new Set(matchedBusinesses.map((b) => Number(b.id)).filter(Boolean))];
  const activeCampaignsMap = await businessOfferService.getActiveEvaluableCampaignsMap(bizIds);

  for (const prodInst of products) {
    const entry = matchedShopMap.get(Number(prodInst.business_id));
    if (!entry) continue;

    const bizCampaigns = activeCampaignsMap.get(Number(prodInst.business_id)) || [];
    const item = sanitizePublicProduct(prodInst, entry.shopEval, queryLoc, bizCampaigns);
    item.business = entry.summary;
    item.business_name = entry.summary.business_name;
    if (item.distance_km == null) item.distance_km = entry.summary.distance_km;
    if (item.distance == null) item.distance = entry.summary.distance;

    for (const w of normalizeText(`${item.name || ''} ${item.brand || ''} ${item.subcategory_name || ''}`).split(' ')) {
      if (w.length >= 4) vocabSet.add(w);
    }

    if (
      filterTarget &&
      !productMatchesCategoryFilter(item, filterTarget, categoryMaster, dynamicSynonyms)
    ) {
      continue;
    }

    if (searchTerm) {
      const searchEval = scoreProductSearch(
        item,
        entry.summary,
        searchTerm,
        categoryMaster,
        dynamicSynonyms
      );
      if (!searchEval.matched) continue;
      item.relevance_score = searchEval.score;
      item.matched_via_typo = searchEval.matchedViaTypo;
      if (searchEval.matchedViaTypo) {
        anyMatchedViaTypo = true;
        Object.assign(typoCorrections, searchEval.typoCorrections);
      }
    }

    if (filterUndeliverable && item.is_deliverable === false) continue;

    productCountByBiz[entry.summary.id] = (productCountByBiz[entry.summary.id] || 0) + 1;
    enriched.push(item);
  }

  const sortMode = (query.sort || (searchTerm ? 'relevance' : 'distance'))
    .toString()
    .toLowerCase();
  enriched.sort((a, b) => {
    if (sortMode === 'relevance' && searchTerm) {
      const relDiff = Number(b.relevance_score || 0) - Number(a.relevance_score || 0);
      if (Math.abs(relDiff) > 0.01) return relDiff;
    }
    if (sortMode === 'price_asc') return getEffectiveProductDisplayPrice(a) - getEffectiveProductDisplayPrice(b);
    if (sortMode === 'price_desc') return getEffectiveProductDisplayPrice(b) - getEffectiveProductDisplayPrice(a);
    if (sortMode === 'discount') {
      return getProductDiscountPercent(b) - getProductDiscountPercent(a);
    }
    if (sortMode === 'bestseller') {
      const ba = a.is_bestseller ? 1 : 0;
      const bb = b.is_bestseller ? 1 : 0;
      if (ba !== bb) return bb - ba;
    }
    const delivA = a.is_deliverable === false ? 1 : 0;
    const delivB = b.is_deliverable === false ? 1 : 0;
    if (delivA !== delivB) return delivA - delivB;

    const da = a.distance_km;
    const db = b.distance_km;
    if (da !== null && db !== null && da !== db) return da - db;
    if (da !== null && db === null) return -1;
    if (da === null && db !== null) return 1;
    return Number(b.id) - Number(a.id);
  });

  const didYouMean = searchTerm
    ? computeDidYouMean(searchTerm, Array.from(vocabSet), typoCorrections)
    : null;

  const hasProdFilter = Boolean(filterTarget || searchTerm);
  const hydratedBusinesses = matchedBusinesses
    .map((b) => ({
      ...b,
      product_count: productCountByBiz[b.id] || 0,
    }))
    .filter((b) => !hasProdFilter || b.product_count > 0);

  const page = Math.max(1, parseInt(query.page || 1, 10));
  const limit = Math.min(100, Math.max(1, parseInt(query.limit || 60, 10)));
  const start = (page - 1) * limit;
  const paged = enriched.slice(start, start + limit);
  const latencyMs = Date.now() - startedAt;

  const resultPayload = {
    total: enriched.length,
    page,
    limit,
    location_context: queryLoc,
    businesses: hydratedBusinesses,
    items: paged,
    products: paged,
    search_meta: {
      query: searchTerm || null,
      normalized_query: searchTerm ? normalizeText(searchTerm) : null,
      sort: sortMode,
      did_you_mean: didYouMean,
      corrected_query: didYouMean,
      matched_via_typo: anyMatchedViaTypo,
      expanded_canonical_keys: signals?.matchedCanonicalKeys || [],
      latency_ms: latencyMs,
    },
  };

  if (cacheEntryKey && !query._skipCache) {
    setCachedSearchPayload(cacheEntryKey, resultPayload).catch(() => {});
  }

  if (shouldLog) {
    logSearchEvent({
      query: searchTerm,
      categoryId: filterTarget?.category_id || (query.category_id ? Number(query.category_id) : null),
      categoryName: filterTarget?.category_name || query.category || null,
      productResultCount: enriched.length,
      matchedViaTypo: anyMatchedViaTypo,
      didYouMean,
      latencyMs,
      locationContext: queryLoc,
      userId: query._viewerUserId || null,
      source: query.source || 'resident_search',
    }).catch(() => {});
  }

  return resultPayload;
};

/**
 * Public: Typeahead autocomplete & spell-correction suggestions for search box
 */
export const getPublicSearchSuggestions = async (query = {}) => {
  const startedAt = Date.now();
  const qText = (query.q ?? query.search ?? '').toString().trim();
  const limit = Math.min(12, Math.max(2, parseInt(query.limit || 6, 10)));
  const queryLoc = businessCoverageService.parseLocationQuery(query);

  const [nearbyCatalog, categoryMaster, dynamicSynonyms, trending] = await Promise.all([
    getPublicProductsNearby({
      ...query,
      q: undefined,
      search: undefined,
      page: 1,
      limit: 100,
      sort: 'distance',
      _skipLog: true,
    }),
    BusinessCategory.findAll({
      where: { is_deleted: false },
      attributes: ['id', 'name', 'icon'],
      raw: true,
    }),
    getDynamicSynonymConfig(),
    getTrendingSearchTerms({ cityName: queryLoc.city_name, limit: 6 }),
  ]);

  const products = nearbyCatalog.products || [];
  const businesses = nearbyCatalog.businesses || [];

  if (!qText) {
    return {
      query: '',
      did_you_mean: null,
      corrected_query: null,
      categories: categoryMaster.slice(0, 6).map((cat) => ({
        category_id: Number(cat.id),
        category_name: cat.name,
        icon: cat.icon || null,
      })),
      products: products.slice(0, limit).map((p) => ({
        id: Number(p.id),
        name: p.name,
        brand: p.brand || null,
        category_id: p.category_id || null,
        category_name: p.category_name || null,
        selling_price: Number(p.selling_price || 0),
        primary_image: p.primary_image || null,
        business_id: Number(p.business_id),
        business_name: p.business_name || p.business?.business_name || null,
        distance_km: p.distance_km ?? null,
      })),
      businesses: businesses.slice(0, Math.min(4, limit)),
      trending_searches: trending,
      latency_ms: Date.now() - startedAt,
    };
  }

  const { aliasToCanonical } = buildEffectiveSynonymDictionaries(dynamicSynonyms);
  const vocabSet = new Set();
  for (const cat of categoryMaster) vocabSet.add(normalizeText(cat.name));
  for (const aliasWord of Object.keys(aliasToCanonical)) {
    for (const w of aliasWord.split(' ')) {
      if (w.length >= 4) vocabSet.add(w);
    }
  }
  for (const p of products) {
    for (const w of normalizeText(`${p.name || ''} ${p.brand || ''} ${p.subcategory_name || ''}`).split(' ')) {
      if (w.length >= 4) vocabSet.add(w);
    }
  }
  for (const b of businesses) {
    for (const w of normalizeText(b.businessName || b.business_name || '').split(' ')) {
      if (w.length >= 4) vocabSet.add(w);
    }
  }

  const typoCorrections = {};
  const scoredProducts = [];
  for (const p of products) {
    const s = scoreProductSearch(p, p.business || null, qText, categoryMaster, dynamicSynonyms);
    if (s.matched) {
      if (s.matchedViaTypo) Object.assign(typoCorrections, s.typoCorrections);
      scoredProducts.push({ ...p, relevance_score: s.score });
    }
  }
  scoredProducts.sort((a, b) => Number(b.relevance_score || 0) - Number(a.relevance_score || 0));

  const scoredBusinesses = [];
  for (const b of businesses) {
    const s = scoreBusinessSearch(b, qText, categoryMaster, dynamicSynonyms);
    if (s.matched) {
      if (s.matchedViaTypo) Object.assign(typoCorrections, s.typoCorrections);
      scoredBusinesses.push({ ...b, relevance_score: s.score });
    }
  }
  scoredBusinesses.sort((a, b) => Number(b.relevance_score || 0) - Number(a.relevance_score || 0));

  const qNorm = normalizeText(qText);
  const suggestedCategories = [];
  const matchedSignals = buildSqlSearchSignals(qText, null, categoryMaster, dynamicSynonyms);
  for (const cat of categoryMaster) {
    const cNorm = normalizeText(cat.name);
    const resolved = resolveCategoryFromMaster(cat.id, cat.name, categoryMaster, dynamicSynonyms);
    const isDirectPrefix = cNorm.startsWith(qNorm) || qNorm.includes(cNorm);
    const isCanonicalHit =
      resolved.canonical_key && matchedSignals.matchedCanonicalKeys.includes(resolved.canonical_key);
    const fuzzyCat = qNorm.length >= 4 ? findBestFuzzyMatch(qNorm, [cNorm]) : null;
    if (isDirectPrefix || isCanonicalHit || fuzzyCat) {
      const catProductCount = products.filter((p) =>
        productMatchesCategoryFilter(
          p,
          { category_id: Number(cat.id), canonical_key: resolved.canonical_key },
          categoryMaster,
          dynamicSynonyms
        )
      ).length;
      suggestedCategories.push({
        category_id: Number(cat.id),
        category_name: cat.name,
        icon: cat.icon || null,
        product_count: catProductCount,
      });
    }
  }

  const didYouMean = computeDidYouMean(qText, Array.from(vocabSet), typoCorrections);

  return {
    query: qText,
    did_you_mean: didYouMean,
    corrected_query: didYouMean,
    categories: suggestedCategories.slice(0, 4),
    products: scoredProducts.slice(0, limit).map((p) => ({
      id: Number(p.id),
      name: p.name,
      brand: p.brand || null,
      category_id: p.category_id || null,
      category_name: p.category_name || null,
      selling_price: Number(p.selling_price || 0),
      mrp: Number(p.mrp || 0),
      primary_image: p.primary_image || null,
      business_id: Number(p.business_id),
      business_name: p.business_name || p.business?.business_name || null,
      distance_km: p.distance_km ?? null,
      relevance_score: p.relevance_score ?? 0,
    })),
    businesses: scoredBusinesses.slice(0, Math.min(4, limit)),
    trending_searches: trending,
    latency_ms: Date.now() - startedAt,
  };
};

/**
 * Public: Get single product details for customers/residents
 * Strips confidential merchant fields (cost price, profit margin, warehouse rack, audit logs)
 * Guards: parent business must be active, verified, and not deleted.
 */
export const getPublicProductById = async (id, query = {}) => {
  const product = await BusinessProduct.findOne({
    where: {
      id,
      status: 'active',
      approval_status: 'approved',
      is_deleted: false,
    },
    include: [
      { model: BusinessCategory, as: 'category', attributes: ['id', 'name', 'icon'] },
    ],
  });

  if (!product) return null;

  // Guard: parent shop must be verified, active, not deleted
  const parentShop = await BusinessProfile.findOne({
    where: {
      id: product.business_id,
      is_deleted: false,
      is_active: true,
      [Op.or]: [
        { is_verified: true },
        { verification_status: { [Op.in]: ['verified', 'approved'] } },
      ],
    },
    attributes: ['id'],
  });
  if (!parentShop) return null;

  const plain = product.toJSON ? product.toJSON() : { ...product.dataValues };

  // Strip private merchant fields
  delete plain.cost_price;
  delete plain.costPrice;
  delete plain.profit_margin;
  delete plain.store_warehouse;
  delete plain.inventoryMovements;
  delete plain.inventory_movements;

  if (Array.isArray(plain.variants)) {
    plain.variants = plain.variants.map((v) => {
      const { cost_price, costPrice, ...publicVariant } = v || {};
      const attrs = resolveVariantAttributes(publicVariant);
      return Object.keys(attrs).length > 0
        ? { ...publicVariant, attributes: attrs }
        : publicVariant;
    });
    plain.variant_axes = buildVariantAxes(plain.variants);
  }

  sanitizePublicProductMedia(plain);
  if (plain.business_id) {
    const campaignsMap = await businessOfferService.getActiveEvaluableCampaignsMap([plain.business_id]);
    const activeCampaigns = campaignsMap.get(Number(plain.business_id)) || [];
    attachActiveOfferToProductPlain(plain, activeCampaigns);
  }

  const queryLoc = businessCoverageService.parseLocationQuery(query);
  if (queryLoc.hasLocationFilter && plain.business_id) {
    const shop = await BusinessProfile.findOne({
      where: { id: plain.business_id, is_deleted: false },
      include: [
        { model: BusinessCoverageArea, as: 'coverageAreas', where: { is_deleted: false, is_active: true }, required: false },
        { model: SocietyBusinessAccess, as: 'societyAccesses', where: { is_deleted: false }, required: false },
      ],
    });
    const shopEval = shop
      ? businessCoverageService.evaluateBusinessMatch(
          shop.toJSON(),
          shop.coverageAreas || [],
          shop.societyAccesses || [],
          queryLoc
        )
      : null;
    const eligibility = businessCoverageService.checkProductDeliveryEligibility(plain, shopEval, queryLoc);
    Object.assign(plain, eligibility);
  }

  return plain;
};
