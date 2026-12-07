import test from "node:test";
import assert from "node:assert/strict";

import {
  parseLeoceramika,
  parsePlitka,
  parseScopedAvailability,
} from "../scripts/lib/simple-product-parser.mjs";

test("LeoCeramika uses the main offer availability, not unrelated page text", () => {
  const html = `
    <span id="site_price">450.5</span>
    <link itemprop="availability" href="https://schema.org/InStock" />
    <div>Відсутні зовнішні ознаки використання</div>
  `;

  assert.deepEqual(parseLeoceramika(html), {
    price: 450.5,
    status: "Є в наявності",
    foundBrand: null,
  });
});

test("related out-of-stock cards cannot override the main in-stock offer", () => {
  const html = `
    <meta itemprop="price" content="11021" />
    <link itemprop="availability" href="https://schema.org/InStock" />
    <div data-layer-params="variant:Нет в наличии">Related item</div>
  `;

  assert.equal(parseScopedAvailability(html), "Є в наявності");
});

test("an explicit main OutOfStock status is preserved even without a price", () => {
  const html = `<link itemprop="availability" href="https://schema.org/OutOfStock" />`;

  assert.deepEqual(parseLeoceramika(html), {
    price: null,
    status: "Немає в наявності",
    foundBrand: null,
  });
});

test("Plitka main out-of-stock status overrides stale in-stock JSON-LD", () => {
  const html = `
    <script type="application/ld+json">{
      "@type":"Product", "brand":{"name":"Golden Tile"},
      "offers":{"price":"535.00","availability":"https://schema.org/InStock"}
    }</script>
    <div class="prod-new-right">
      <div class="detail-avail">Немає в наявності</div>
      <span id="textdec_flash"><span>535.00</span> грн</span>
    </div>
    <div class="our-serv-tablet"></div>
  `;

  assert.deepEqual(parsePlitka(html), {
    price: 535,
    status: "Немає в наявності",
    foundBrand: "Golden Tile",
  });
});

test("Plitka reports a missing visible price instead of stale JSON-LD price", () => {
  const html = `
    <script type="application/ld+json">{
      "@type":"Product", "brand":{"name":"Megagres"},
      "offers":{"price":"1173.12","availability":"https://schema.org/InStock"}
    }</script>
    <div class="prod-new-right">
      <div class="detail-avail">В наявності</div>
      <p>Продається через роздрібну мережу</p>
    </div>
    <div class="our-serv-tablet"></div>
  `;

  assert.deepEqual(parsePlitka(html), {
    price: null,
    status: "Ціна відсутня",
    foundBrand: "Megagres",
  });
});

test("Plitka prefers the visible promotional price", () => {
  const html = `
    <script type="application/ld+json">{
      "@type":"Product", "brand":{"name":"Golden Tile"},
      "offers":{"price":"588.50","availability":"https://schema.org/InStock"}
    }</script>
    <div class="prod-new-right">
      <div class="detail-avail">В наявності</div>
      <span id="old-price-product">588.50 грн</span>
      <span id="textdec_flash"><span>528.00</span> грн</span>
    </div>
    <div class="our-serv-tablet"></div>
  `;

  assert.deepEqual(parsePlitka(html), {
    price: 528,
    status: "Є в наявності",
    foundBrand: "Golden Tile",
  });
});

test("Plitka keeps the price of an out-of-stock item that can still be bought", () => {
  const html = `
    <div class="prod-new-right">
      <div class="detail-avail">Нет в наличии</div>
      <span id="old-price-product">4 780,69 грн/м2</span>
      <span id="textdec_flash"><span>4 346,08</span> грн/м2</span>
      <button class="buy_button" onclick="smallBasket.basketAddItem(347191);">Купить</button>
    </div>
    <div class="our-serv-tablet"></div>
  `;

  assert.deepEqual(parsePlitka(html), {
    price: 4346.08,
    status: "Доступний під замовлення",
    foundBrand: null,
  });
});

test("Plitka out-of-stock item stays out of stock without a working buy button", () => {
  const page = (button) => `
    <div class="prod-new-right">
      <div class="detail-avail">Нет в наличии</div>
      <span id="textdec_flash"><span>535.00</span> грн</span>
      ${button}
    </div>
    <div class="our-serv-tablet"></div>
  `;

  for (const button of [
    "<!-- <button class=\"buy_button\">Купить</button> -->",
    "<button class=\"buy_button\" disabled>Купить</button>",
  ]) {
    assert.equal(parsePlitka(page(button)).status, "Немає в наявності");
  }
});
