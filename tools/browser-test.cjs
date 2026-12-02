const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const BASE = process.env.BASE || 'http://127.0.0.1:8095';
const SHOT = (n) => path.join(__dirname, '..', 'shots', n);
fs.mkdirSync(path.dirname(SHOT('x.png')), { recursive: true });

(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();

  const logs = [];
  page.on('console', m => logs.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', e => logs.push(`[PAGEERROR] ${e.message}`));

  console.log('goto', BASE);
  const resp = await page.goto(BASE, { waitUntil: 'networkidle', timeout: 60000 });
  console.log('status', resp.status());
  await page.waitForTimeout(1200);
  await page.screenshot({ path: SHOT('01-home.png'), fullPage: false });

  // 健康模型
  const file = process.argv[2] || path.join(__dirname, 'testdata', 'messy.stl');
  console.log('upload', file);
  await page.setInputFiles('#fileInput', file);
  await page.waitForSelector('#workspace:not(.hidden)', { timeout: 120000 });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: SHOT('02-loaded.png'), fullPage: false });

  const before = await page.locator('#statsBefore').innerText();
  const defects = await page.locator('#defects').innerText();
  console.log('BEFORE STATS:', before.replace(/\n/g, ' | '));
  console.log('DEFECTS:', defects.replace(/\n/g, ' | '));

  // 检查 canvas 是否真的画出了东西
  const notBlank = await page.evaluate(() => {
    const c = document.querySelector('#view');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return { ok: false, reason: 'no webgl' };
    const px = new Uint8Array(4 * 64 * 64);
    gl.readPixels(c.width / 2 - 32, c.height / 2 - 32, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let nonbg = 0;
    for (let i = 0; i < px.length; i += 4) {
      if (Math.abs(px[i] - 15) > 6 || Math.abs(px[i + 1] - 20) > 6 || Math.abs(px[i + 2] - 32) > 6) nonbg++;
    }
    return { ok: nonbg > 200, nonbg, w: c.width, h: c.height };
  });
  console.log('CANVAS:', JSON.stringify(notBlank));

  // 修复
  await page.click('#btnRepair');
  await page.waitForSelector('#resultCard:not(.hidden)', { timeout: 300000 });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: SHOT('03-repaired.png'), fullPage: false });

  const after = await page.locator('#statsAfter').innerText();
  const defAfter = await page.locator('#defectsAfter').innerText();
  console.log('AFTER STATS:', after.replace(/\n/g, ' | '));
  console.log('AFTER DEFECTS:', defAfter.replace(/\n/g, ' | '));

  // 打开日志
  await page.click('.logs summary');
  await page.waitForTimeout(400);
  console.log('LOGS:', (await page.locator('#logBox').innerText()).replace(/\n/g, ' | '));

  // 下载
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), page.click('#dlStl')]);
  const dlPath = SHOT('download.stl');
  await dl.saveAs(dlPath);
  console.log('DOWNLOAD:', dl.suggestedFilename(), fs.statSync(dlPath).size, 'B');

  // 切回修复前
  await page.click('.seg button[data-view="before"]');
  await page.waitForTimeout(1200);
  await page.screenshot({ path: SHOT('04-before-view.png'), fullPage: false });

  // 滚到说明区
  await page.evaluate(() => document.querySelector('#help').scrollIntoView());
  await page.waitForTimeout(500);
  await page.screenshot({ path: SHOT('05-docs.png'), fullPage: false });

  console.log('--- console ---');
  console.log(logs.join('\n') || '(clean)');

  await browser.close();
})().catch(e => { console.error('FAIL', e); process.exit(1); });
