// 双模式测试：本地模式 + 服务器模式
const { chromium } = require('playwright');
const path = require('path');

const BASE = process.env.BASE || 'http://127.0.0.1:8095/';
const FILE = process.argv[2] || 'stlrepair/tools/testdata/messy.stl';

(async () => {
  const b = await chromium.launch({ args: ['--js-flags=--max-old-space-size=6144'] });
  const p = await (await b.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('PAGEERROR ' + e.message));
  p.on('console', m => { if (m.type() === 'error') errs.push(m.text()); });
  p.on('dialog', async d => { console.log('  DIALOG:', d.message()); await d.dismiss(); });

  await p.goto(BASE, { waitUntil: 'networkidle' });
  console.log('页面加载完成');
  await p.screenshot({ path: 'stlrepair/shots/dual-home.png' });

  const runMode = async (mode) => {
    console.log(`\n===== ${mode === 'local' ? '本地模式' : '服务器模式'} =====`);
    await p.evaluate((m) => {
      const btn = document.querySelector(`#modeSwitch button[data-mode="${m}"]`);
      btn && btn.click();
    }, mode);
    await p.waitForTimeout(300);
    const active = await p.locator('#modeSwitch button.active b').innerText();
    console.log('  当前模式:', active);

    await p.reload({ waitUntil: 'networkidle' });
    // reload 后 localStorage 会恢复上次模式，重新点一次
    await p.evaluate((m) => {
      document.querySelector(`#modeSwitch button[data-mode="${m}"]`).click();
    }, mode);
    await p.waitForTimeout(300);

    const t0 = Date.now();
    await p.setInputFiles('#fileInput', path.resolve(FILE));
    await p.waitForSelector('#workspace:not(.hidden)', { timeout: 300000 });
    console.log(`  解析 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    console.log('  前:', (await p.locator('#statsBefore').innerText()).replace(/\n/g, ' | '));

    const t1 = Date.now();
    await p.evaluate(() => document.querySelector('#btnRepair').click());
    await p.waitForSelector('#resultCard:not(.hidden)', { timeout: 600000 });
    console.log(`  修复 ${((Date.now() - t1) / 1000).toFixed(1)}s`);
    console.log('  后:', (await p.locator('#statsAfter').innerText()).replace(/\n/g, ' | '));
    console.log('  横幅:', (await p.locator('#resultBanner').innerText()).replace(/\n/g, ' '));
    await p.waitForTimeout(1500);
    await p.screenshot({ path: `stlrepair/shots/dual-${mode}.png` });
  };

  await runMode('local');
  await runMode('server');

  console.log('\nerrors:', errs.length ? errs.join(' | ') : 'none');
  await b.close();
})();
