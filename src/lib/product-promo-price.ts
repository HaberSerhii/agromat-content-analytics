type PromoPriceInput = {
  price: number | null;
  priceBase: number | null;
  discountPct: number | null;
};

/**
 * Discount percentage of the product's current promo price, or null when the
 * product sells at its base price. The catalog API's `is_on_sale` flag is not
 * reliable, so a promo price is recognised by `discount_pct` or by the current
 * price being lower than the base price.
 */
export function promoDiscountPct(product: PromoPriceInput): number | null {
  if (product.discountPct != null && product.discountPct > 0) return product.discountPct;
  const { price, priceBase } = product;
  if (price != null && priceBase != null && priceBase > 0 && price > 0 && price < priceBase) {
    return Math.round((1 - price / priceBase) * 1000) / 10;
  }
  return null;
}

export function hasPromoPrice(product: PromoPriceInput): boolean {
  return promoDiscountPct(product) != null;
}
