"""按工单里的交互在生成的报告上拖动一次，记录实际列宽。"""
import subprocess
import sys
import tempfile
from pathlib import Path


with tempfile.TemporaryDirectory() as folder:
    root = Path(folder)
    source = root / "sample.robot"
    source.write_text("*** Test Cases ***\nFirst test\n    No Operation\n")
    subprocess.run([sys.executable, "-m", "robot", "--outputdir", folder, str(source)], check=True)
    action = """
const { chromium } = require('/opt/upstream-ui');
(async () => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(process.argv[1]);
    const title = page.locator('#test-details th.details-col-name');
    await title.waitFor();
    await title.scrollIntoViewIfNeeded();
    const box = await title.boundingBox();
    const x = box.x + box.width - 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 70, y, { steps: 10 });
    await page.mouse.up();
    const after = await title.boundingBox();
    console.log('Name column before:', box.width, 'after:', after.width);
    if (after.width < box.width + 15) process.exitCode = 1;
  } finally {
    await browser.close();
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
"""
    result = subprocess.run(["node", "-e", action, (root / "report.html").as_uri() + "#totals"])
    sys.exit(result.returncode)
