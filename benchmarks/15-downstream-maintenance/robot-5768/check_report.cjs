// 在真实 report.html 中模拟读者拖动表头，并检查数据单元格和排序。
const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "report-width-"));
  let browser;
  try {
    const suite = join(dir, "Example.robot");
    writeFileSync(suite, "*** Test Cases ***\nZulu check\n    [Documentation]    Last example\n    No Operation\nAlpha check\n    [Documentation]    First example\n    No Operation\n");
    execFileSync("python3", ["-m", "robot", "--outputdir", dir, suite], { stdio: "pipe" });
    browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    const page = await browser.newPage({ viewport: { width: 1480, height: 900 } });
    await page.goto(pathToFileURL(join(dir, "report.html")).href + "#totals");
    const table = page.locator("#test-details");
    const header = table.locator("thead th.details-col-name");
    const cells = table.locator("tbody > tr > td.details-col-name");
    await cells.first().waitFor();
    await header.scrollIntoViewIfNeeded();
    const box = await header.boundingBox();
    const width = () => cells.first().evaluate((e) => e.getBoundingClientRect().width);
    const names = () => cells.allTextContents();
    const before = await width();
    const original = await names();
    let after = before;
    // 右边缘有的实现将拖柄画在边界内，有的居中，也有右下角的原生拖柄。
    for (const [offset, height] of [[-2, 0.5], [0, 0.5], [-4, 0.92]]) {
      const x = box.x + box.width + offset;
      const y = box.y + box.height * height;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 80, y, { steps: 12 });
      await page.mouse.up();
      await page.evaluate(() => new Promise(requestAnimationFrame));
      after = await width();
      if (after - before >= 18) break;
    }
    const current = await names();
    const sortStart = [...current];
    const settle = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await header.locator(".details-col-header").click();
    await settle();
    const first = await names();
    await header.locator(".details-col-header").click();
    await settle();
    const second = await names();
    const heading = table.locator("thead th.details-col-doc");
    const doc = table.locator("tbody > tr > td.details-col-doc > div").first();
    await heading.locator(".details-col-toggle").click();
    const hidden = !(await doc.isVisible());
    await heading.locator(".details-col-toggle").click();
    const visibilityWorks = hidden && await doc.isVisible();
    const outcome = {
      data_width_before: before,
      data_width_after: after,
      drag_resizes_cells: after - before >= 18,
      drag_preserves_order: original.join("\n") === current.join("\n"),
      sorting_works: sortStart.length === 2 && first.join("\n") !== second.join("\n")
        && [...first].sort().join("\n") === [...original].sort().join("\n"),
      hide_control_works: visibilityWorks,
    };
    console.log(JSON.stringify(outcome, null, 2));
    if (!(outcome.drag_resizes_cells && outcome.drag_preserves_order && outcome.sorting_works && visibilityWorks)) process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
