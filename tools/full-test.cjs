const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const BASE = process.env.BASE || 'http://127.0.0.1:8095';
const SHOT = (n) => path.join(__dirname, '..', 'shots', n);
const DIR = path.join(__dirname, 'testdata');

(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 980 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const logs = [];
  page.on('console', m => { if (m.type() === 'error') logs.push(`[ERR] ${m.text()}`); });
  page.on('pageerror', e => logs.push(`[PAGEERROR] ${e.message}`));

  async function run(label, file, opts = {}, shotPrefix = '') {
    console.log(`\n===== ${label} =====`);
    const t0 = Date.now();
    await page.goto(BASE, { waitUntil: 'networkidle', timeout: 60000 });
    await page.setInputFiles('#fileInput', file);
    await page.waitForSelector('#workspace:not(.hidden)', { timeout: 180000 });
    const uploadMs = Date.now() - t0;
    await page.waitForFunction(() => document.querySelector('#loadingModel').classList.contains('hidden'), { timeout: 180000 });
    await page.waitForTimeout(800);

    const before = await page.locator('#statsBefore').innerText();
    console.log(`[上传 ${uploadMs}ms] ${before.replace(/\n/g, ' | ')}`);

    if (opts.voxel) await page.check('#oVoxel');
    if (opts.largest) await page.check('#oLargest');
    if (opts.decimate) await page.fill('#oDecimate', String(opts.decimate));
    if (opts.smooth) await page.fill('#oSmooth', String(opts.smooth));

    const t1 = Date.now();
    await page.click('#btnRepair');
    await page.waitForSelector('#resultCard:not(.hidden)', { timeout: 600000 });
    const repairMs = Date.now() - t1;
    await page.waitForTimeout(1200);
    const after = await page.locator('#statsAfter').innerText();
    console.log(`[修复 ${repairMs}ms] ${after.replace(/\n/g, ' | ')}`);
    console.log('BANNER:', (await page.locator('#resultBanner').innerText()).replace(/\n/g, ' '));

    if (shotPrefix) await page.screenshot({ path: SHOT(shotPrefix + '.png') });

    // 校验下载
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 120000 }), page.click('#dlStl')]);
    const p = SHOT(`dl-${shotPrefix || 'x'}.stl`);
    await dl.saveAs(p);
    console.log('DL:', dl.suggestedFilename(), fs.statSync(p).size, 'B');
    return { before, after, uploadMs, repairMs };
  }

  try {
    await run('对象卡（多壳体+负索引 OBJ）', path.join(DIR, 'boxes.obj'), {}, '10-obj-boxes');
    await run('翻面球', path.join(DIR, 'flipped.stl'), {}, '11-flipped');
    await run('四面片 OBJ', path.join(DIR, 'quad.obj'), {}, '12-quad');
    await run('空洞球 + 减面 3000 + 平滑 2', path.join(DIR, 'holey.stl'), { decimate: 3000, smooth: 2 }, '13-decimate');
    await run('体素重建（强力修复）', path.join(DIR, 'messy.stl'), { voxel: true }, '14-voxel');
    // 大模型：本地默认不带（63MB），需要时用 tools/make_huge.py 生成后传入
    const huge = path.join(DIR, 'huge_1.3m.stl');
    if (fs.existsSync(huge)) await run('大模型 1.3M 面', huge, {}, '15-huge');
    else console.log('\n(跳过 1.3M 大模型用例：tools/testdata/huge_1.3m.stl 不存在)');
  } catch (e) {
    console.error('FAIL', e.message);
    await page.screenshot({ path: SHOT('99-fail.png') });
    process.exitCode = 1;
  }

  console.log('\n--- console errors ---');
  console.log(logs.length ? logs.join('\n') : '(clean)');
  await browser.close();
})();
