// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  invoiceTotalScript, readInvoiceTotalInPage, readWholeFoodsDetailsInPage, wholeFoodsDetailsScript, wholeFoodsDetailsUrl,
  wholeFoodsInvoiceUrl,
} from "../wholeFoodsDetails";

// The injected "View all items" logic against a minimal page built from the
// real details-page structure: the first 3 items render, the rest appear
// (after a delay) once the control is clicked, ending with "Collapse".

const FIXTURES = resolve(__dirname, "fixtures/wholefoods");
const full = readFileSync(resolve(FIXTURES, "order-113-3165285-2086601.txt"), "utf8").trim().split("\n");
const collapsed = readFileSync(resolve(FIXTURES, "order-113-3165285-2086601.collapsed.txt"), "utf8").trim().split("\n");

const OPTS = { timeoutMs: 1000, pollMs: 10, stablePolls: 2 };
const header = full.slice(0, 4);   // Purchased at / Whole Foods Market / Purchased on / Items in your order
const itemLines = full.slice(4, -1); // without "Collapse"

function itemBlocks(lines: string[]): string {
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i += 4) {
    blocks.push(`<div class="item">${lines.slice(i, i + 4).map(l => `<div>${l}</div>`).join("")}</div>`);
  }
  return blocks.join("");
}

function buildPage({ expandDelayMs = 30, collapse = true, grows = true } = {}) {
  document.body.innerHTML = `
    <nav><a href="/your-orders">Your Orders</a></nav>
    <div id="order">
      ${header.slice(0, 3).map(l => `<div>${l}</div>`).join("")}
      <h2>${header[3]}</h2>
      <div id="items">${itemBlocks(itemLines.slice(0, 12))}</div>
      <div id="more"><a href="#" id="view-all"><span>View all items</span></a></div>
    </div>
    <footer>Conditions of Use</footer>`;
  document.getElementById("view-all")!.addEventListener("click", (e) => {
    e.preventDefault();
    setTimeout(() => {
      if (grows) document.getElementById("items")!.innerHTML = itemBlocks(itemLines);
      document.getElementById("more")!.innerHTML = collapse ? `<a href="#">Collapse</a>` : "";
    }, expandDelayMs);
  });
}

const read = () => readWholeFoodsDetailsInPage(OPTS);

afterEach(() => { document.body.innerHTML = ""; });

describe("readWholeFoodsDetailsInPage", () => {
  it("starts from the collapsed fixture's structure", () => {
    expect(collapsed.at(-1)).toBe("View all items");
    expect(itemLines.slice(0, 12)).toEqual(collapsed.slice(4, -1));
  });

  it("clicks View all items and waits for Collapse", async () => {
    buildPage();
    const result = await read();
    expect(result).toMatchObject({ expanded: true, complete: true });
    for (const line of [...itemLines, "Collapse"]) expect(result.text).toContain(line);
    expect(result.text).toContain("Purchased on Saturday, November 28, 2026");
    expect(result.text).not.toContain("Conditions of Use");
  });

  it("finishes once the item count stops growing when there is no Collapse", async () => {
    buildPage({ collapse: false });
    const result = await read();
    expect(result).toMatchObject({ expanded: true, complete: true });
    expect(result.text).toContain("Bag Fee");
  });

  it("gives up gracefully when the list never expands", async () => {
    buildPage({ grows: false, collapse: false, expandDelayMs: 5000 });
    const started = Date.now();
    const result = await read();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(result).toMatchObject({ expanded: true, complete: false });
    expect(result.text).not.toContain("Bag Fee");
  });

  it("reads a page that already shows every item without clicking", async () => {
    buildPage();
    document.getElementById("items")!.innerHTML = itemBlocks(itemLines);
    document.getElementById("more")!.innerHTML = "";
    expect(await read()).toMatchObject({ expanded: false, complete: true });
  });
});

describe("helpers", () => {
  it("builds the details URL only for real order ids", () => {
    expect(wholeFoodsDetailsUrl("113-3165285-2086601")).toBe("https://www.amazon.com/fopo/order-details?orderID=113-3165285-2086601");
    expect(wholeFoodsDetailsUrl("x&next=https://evil.example")).toBeNull();
  });

  it("serializes the options into the injected script", () => {
    expect(wholeFoodsDetailsScript(OPTS)).toContain(JSON.stringify(OPTS));
  });
});

describe("readInvoiceTotalInPage", () => {
  it("prefers the grand total and reads thousands", () => {
    document.body.innerHTML = `<table><tr><td>Item(s) Subtotal:</td><td>$1,000.00</td></tr>
      <tr><td><b>Grand Total:</b></td><td><b>$1,043.10</b></td></tr></table>`;
    expect(readInvoiceTotalInPage()).toBe(1043.1);
    expect((0, eval)(invoiceTotalScript())).toBe(1043.1);
  });

  it("falls back to Order Total, else null", () => {
    document.body.innerHTML = `<div><span>Order Total</span> <span>$96.59</span></div>`;
    expect(readInvoiceTotalInPage()).toBe(96.59);
    document.body.innerHTML = `<div>No prices here</div>`;
    expect(readInvoiceTotalInPage()).toBeNull();
  });

  it("builds invoice URLs only for safe order ids", () => {
    expect(wholeFoodsInvoiceUrl("113-6963532-8172260"))
      .toBe("https://www.amazon.com/gp/css/summary/print.html?orderID=113-6963532-8172260");
    expect(wholeFoodsInvoiceUrl("x&y")).toBeNull();
  });
});
