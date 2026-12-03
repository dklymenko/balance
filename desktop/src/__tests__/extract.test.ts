// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { extractionScript } from "../extract";
import { BUNDLED_SELECTORS } from "../selectors";
import type { AmazonOrder } from "../types";

// The injected order-history extraction against pages built from the real
// Whole Foods pickup card (fixture: its rendered text) with wrapper markup
// like amazon.com's, next to regular Amazon order cards.

const CARD = readFileSync(
  resolve(__dirname, "fixtures/wholefoods/order-card-113-6963532-8172260.txt"), "utf8",
).trim().split("\n");

function regularCard(id: string, date: string, total: string, title: string): string {
  return `
    <div class="order-card js-order-card">
      <div class="a-box-group"><div class="a-box order-header"><div class="a-box-inner">
        <div class="a-fixed-right-grid"><div class="a-fixed-right-grid-inner">
          <div class="a-fixed-right-grid-col a-col-left"><div class="a-row">
            <div class="a-column a-span3"><div class="a-row a-size-mini">Order placed</div><div class="a-row"><span class="a-size-base">${date}</span></div></div>
            <div class="a-column a-span2"><div class="a-row a-size-mini">Total</div><div class="a-row"><span class="a-size-base">${total}</span></div></div>
          </div></div>
          <div class="a-fixed-right-grid-col a-col-right"><div class="yohtmlc-order-id"><span>Order # </span><bdi dir="ltr">${id}</bdi></div>
            <a class="a-link-normal" href="/gp/your-account/order-details?orderID=${id}&ref=ppx_yo2ov_dt_b_fed_order_details">View order details</a>
          </div>
        </div></div>
      </div></div>
      <div class="a-box delivery-box"><div class="a-box-inner">
        <a class="a-link-normal" href="/dp/B0TEST${id.slice(-4)}?ref=ppx">${title}</a>
      </div></div></div>
    </div>`;
}

// The Whole Foods card: same text as the fixture, but none of the regular
// card's column markup, and the total in a plain secondary span.
function wholeFoodsCard(id: string, lines: { date: string; total: string | null; store: string }): string {
  const details = `https://www.amazon.com/fopo/order-details?orderID=${id}&ref=ppx_yo2ov_dt_b_fed_wwgs_yo_ftr`;
  return `
    <div class="order-card js-order-card">
      <div class="a-box-group"><div class="a-box"><div class="a-box-inner">
        <div class="a-row"><div class="a-column">
          <ul class="a-unordered-list a-nostyle a-horizontal">
            <li><span class="a-list-item"><div><span class="a-size-mini a-color-secondary">${CARD[0]}</span></div><div><span class="a-size-base a-color-secondary aok-break-word">${lines.date}</span></div></span></li>
            ${lines.total === null ? "" : `<li><span class="a-list-item"><div><span class="a-size-mini a-color-secondary">${CARD[2]}</span></div><div><span class="a-size-base a-color-secondary aok-break-word">${lines.total}</span></div></span></li>`}
            <li><span class="a-list-item"><div><span class="a-size-mini a-color-secondary">${CARD[4]}</span></div><div><span class="a-size-base">${lines.store}</span></div></span></li>
          </ul>
        </div>
        <div class="a-column a-text-right"><div><span class="a-color-secondary">Order # </span><span>${id}</span></div>
          <div><span class="a-declarative"><a class="a-link-normal" href="${details}">View order details</a></span>
          <a class="a-link-normal" href="https://www.amazon.com/gp/css/summary/print.html?orderID=${id}&ref=ppx">View invoice</a></div>
        </div></div>
      </div></div>
      <div class="a-box"><div class="a-box-inner">
        <div><span>${CARD[8]}</span></div>
        <div><span class="a-size-medium">${CARD[9]}</span> <span>${CARD[10]}</span></div>
        <div><a class="a-button-text" href="${details}">View order details</a></div>
      </div></div></div>
    </div>`;
}

function page(cards: string[]) {
  document.body.innerHTML = `
    <div id="navbar"><a href="/your-orders/orders">Returns & Orders</a></div>
    <div class="your-orders-content-container"><div class="your-orders-content-container__content">
      <div class="a-row"><span>${cards.length} orders placed in</span></div>
      ${cards.join("")}
    </div></div>`;
}

const extract = (): AmazonOrder[] => (0, eval)(extractionScript(BUNDLED_SELECTORS.orderCard));

afterEach(() => { document.body.innerHTML = ""; });

describe("extractionScript", () => {
  it("reads the real Whole Foods pickup card as a Whole Foods order", () => {
    page([wholeFoodsCard("113-6963532-8172260", { date: CARD[1], total: CARD[3], store: CARD[5] })]);
    expect(extract()).toEqual([{
      amazon_order_id: "113-6963532-8172260", order_date: "2026-11-29", amount_usd: 96.59, items: [], whole_foods: true,
    }]);
  });

  it("reads regular and Whole Foods cards on one page, each once", () => {
    page([
      regularCard("112-1111111-1111111", "November 30, 2026", "$1,234.50", "Echo Dot"),
      wholeFoodsCard("113-6963532-8172260", { date: CARD[1], total: CARD[3], store: CARD[5] }),
      regularCard("112-2222222-2222222", "November 28, 2026", "$22.22", "USB-C cable"),
      wholeFoodsCard("113-0000000-0000001", { date: "November 20, 2026", total: "$1,043.10", store: "Mountain View" }),
    ]);
    const orders = extract();
    expect(orders).toHaveLength(4);
    expect(orders.filter(o => !o.whole_foods)).toEqual([
      { amazon_order_id: "112-1111111-1111111", order_date: "2026-11-30", amount_usd: 1234.5, items: ["Echo Dot"], whole_foods: false },
      { amazon_order_id: "112-2222222-2222222", order_date: "2026-11-28", amount_usd: 22.22, items: ["USB-C cable"], whole_foods: false },
    ]);
    expect(orders.filter(o => o.whole_foods).map(o => [o.amazon_order_id, o.order_date, o.amount_usd])).toEqual([
      ["113-6963532-8172260", "2026-11-29", 96.59],
      ["113-0000000-0000001", "2026-11-20", 1043.1],
    ]);
  });

  it("reads the total when the card shows its labels in capitals, as the live page does", () => {
    // amazon.com styles the labels uppercase; innerText returns "ORDER PLACED" / "TOTAL".
    const card = wholeFoodsCard("113-6963532-8172260", { date: CARD[1], total: CARD[3], store: CARD[5] })
      .replace(`>${CARD[0]}<`, ">ORDER PLACED<").replace(`>${CARD[2]}<`, ">TOTAL<");
    page([card]);
    expect(extract()).toEqual([{
      amazon_order_id: "113-6963532-8172260", order_date: "2026-11-29", amount_usd: 96.59, items: [], whole_foods: true,
    }]);
  });

  it("marks a Whole Foods card without a total to be read from its invoice", () => {
    page([
      regularCard("112-1111111-1111111", "November 30, 2026", "$15.00", "Echo Dot"),
      wholeFoodsCard("113-6963532-8172260", { date: CARD[1], total: null, store: CARD[5] }),
    ]);
    const wf = extract().filter(o => o.whole_foods);
    expect(wf).toEqual([{
      amazon_order_id: "113-6963532-8172260", order_date: "2026-11-29", amount_usd: 0, items: [], whole_foods: true, needs_total: true,
    }]);
  });

  it("counts a card as Whole Foods even without the Whole Foods Market line", () => {
    page([wholeFoodsCard("113-6963532-8172260", { date: CARD[1], total: CARD[3], store: CARD[5] })
      .replace(CARD[8], "")]);
    expect(extract()).toMatchObject([{ amazon_order_id: "113-6963532-8172260", whole_foods: true }]);
  });
});
