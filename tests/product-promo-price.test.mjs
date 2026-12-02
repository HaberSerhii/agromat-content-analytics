import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceLoader } from './helpers/load-source.mjs';
const { promoDiscountPct, hasPromoPrice } = sourceLoader()('@/lib/product-promo-price');
test('discount_pct marks a promo price', () => {
  assert.equal(promoDiscountPct({ price: 850, priceBase: 1000, discountPct: 15 }), 15);
  assert.equal(hasPromoPrice({ price: 850, priceBase: 1000, discountPct: 15 }), true);
});
test('a price below the base price is a promo even without discount_pct', () => {
  assert.equal(promoDiscountPct({ price: 750, priceBase: 1000, discountPct: null }), 25);
});
test('base-price products have no promo price', () => {
  assert.equal(promoDiscountPct({ price: 1000, priceBase: 1000, discountPct: 0 }), null);
  assert.equal(promoDiscountPct({ price: null, priceBase: null, discountPct: null }), null);
  assert.equal(hasPromoPrice({ price: 1200, priceBase: 1000, discountPct: null }), false);
});
