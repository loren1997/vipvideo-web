// Run from the repository after installing the web development dependencies.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
const { chromium } = createRequire(new URL('../../web/package.json', import.meta.url))('playwright');
const source = '../app/src/main/java/io/github/loren1997/vipvideoweb/';
async function script(file, name) {
  const java = await readFile(new URL(source + file + '.java', import.meta.url), 'utf8');
  return java.split(name + ' = """')[1].split('"""')[0].trim();
}
const install = await script('DocumentChooser', 'INSTALL');
const close = await script('MainActivity', 'CLOSE_SUBTITLES');
const tvBack = await script('MainActivity', 'TV_BACK') + close;
const tvChannelKey = await script('MainActivity', 'TV_CHANNEL_KEY');
const tvFocus = await script('MainActivity', 'TV_FOCUS_SCRIPT');
const pageReady = await script('MainActivity', 'PAGE_READY');
const browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_EXECUTABLE, args: ['--mute-audio'] });
try {
  const page = await browser.newPage();
  // An HTTP 200 shell with both views hidden is the old-WebView black screen.
  await page.setContent('<a href="#content">跳到内容</a><section id="login-view" hidden>登录</section><div id="app-view" hidden>首页</div>');
  assert.equal(await page.evaluate(pageReady), false);
  await page.evaluate(() => { document.querySelector('#login-view').hidden = false; });
  assert.equal(await page.evaluate(pageReady), true);
  await page.evaluate(() => {
    document.querySelector('#login-view').hidden = true;
    document.body.insertAdjacentHTML('beforeend', '<div id="boot-status">加载中</div>');
  });
  assert.equal(await page.evaluate(pageReady), false);
  await page.evaluate(() => { document.querySelector('#boot-status').dataset.failed = 'true'; });
  assert.equal(await page.evaluate(pageReady), true);
  await page.evaluate(() => {
    document.querySelector('#boot-status').hidden = true;
    document.querySelector('#app-view').hidden = false;
  });
  assert.equal(await page.evaluate(pageReady), true);
  await page.setContent('<body></body>');
  assert.equal(await page.evaluate(pageReady), false);
  await page.setContent('<form>Sign in</form>');
  assert.equal(await page.evaluate(pageReady), true);
  console.log('PASS Android startup detects blank documents, delayed login / home and visible startup failure');
  await page.setContent('<button id="open">字幕</button><section class="player-subtitles" id="player-subtitle-menu">' +
    '<button class="subtitle-close">×</button><div class="subtitle-actions"><button>本机文件</button>' +
    '<input type="file" accept=".srt,.vtt,.ass" hidden></div></section><input type="file" class="import-file">' +
    '<input type="file" id="unknown"><iframe srcdoc="<input class=import-file type=file>"></iframe>');
  await page.evaluate(() => {
    document.addEventListener('click', event => {
      if (event.target.type === 'file') event.preventDefault();
    });
    document.querySelector('.subtitle-actions button').onclick = () => document.querySelector('.subtitle-actions input').click();
    document.querySelector('.subtitle-close').onclick = () => {
      document.querySelector('#player-subtitle-menu').hidden = true;
      document.querySelector('#open').focus();
    };
  });
  await page.evaluate(install);
  await page.evaluate(install);
  const take = () => page.evaluate(() => window.__vipTakeImport());
  assert.equal(await take(), '');
  await page.locator('.subtitle-actions button').focus();
  await page.keyboard.press('Enter');
  assert.equal(await take(), 'subtitle');
  assert.equal(await take(), '');
  assert.equal(await page.evaluate(close), true);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'open');
  assert.equal(await page.evaluate(close), false);
  await page.locator('.import-file').click();
  assert.equal(await take(), 'config');
  await page.locator('#unknown').click();
  assert.equal(await take(), '');
  await page.locator('.import-file').click();
  await page.evaluate(() => document.querySelector('iframe').contentDocument.querySelector('input').focus());
  assert.equal(await take(), '');
  await page.locator('.import-file').click();
  await page.evaluate(() => document.querySelector('.import-file').remove());
  assert.equal(await take(), '');
  for (const [width, height] of [[1280, 720], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => {
      document.querySelector('#player-subtitle-menu').hidden = false;
      window.presses = 0;
      window.__vipTvBack = () => ++window.presses === 1;
    });
    assert.equal(await page.evaluate('Date.now() > 0 ? false : ' + tvBack), false);
    assert.equal(await page.evaluate(() => window.presses), 0);
    assert.equal(await page.evaluate(tvBack), true);
    assert.equal(await page.evaluate(() => window.presses), 1);
    assert.equal(await page.locator('#player-subtitle-menu').isVisible(), true);
    assert.equal(await page.evaluate(tvBack), 'home');
    assert.equal(await page.evaluate(() => window.presses), 2);
    await page.evaluate(() => { delete window.__vipTvBack; });
    assert.equal(await page.evaluate(tvBack), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'open');
    assert.equal(await page.evaluate(tvBack), false);
    console.log('PASS Android TV single-level Back and old-page fallback', width, height);
  }
  console.log('PASS Android TV subtitle focus, Back, single-use document picker and frame isolation');
  const live = await browser.newPage();
  await live.setContent('<main id="app-view"><section class="live-layout"><button>直播频道</button><video tabindex="0"></video><input type="text"></section></main>');
  await live.evaluate(() => {
    location.hash = 'live?category=卫视';
    window.channels = [];
    window.starts = 0;
    document.querySelector('button').onclick = () => window.starts++;
    window.addEventListener('keydown', event => {
      if (event.key === 'ChannelUp' || event.key === 'ChannelDown') {
        event.preventDefault();
        window.channels.push([event.key, event.target.tagName, event.defaultPrevented]);
      }
    });
  });
  await live.evaluate(tvFocus);
  await live.evaluate(tvFocus);
  await live.locator('button').focus();
  await live.keyboard.down('Enter');
  await live.keyboard.down('Enter');
  await live.keyboard.up('Enter');
  assert.equal(await live.evaluate(() => window.starts), 1);
  const channel = key => live.evaluate(tvChannelKey + "('" + key + "')");
  await channel('ChannelUp');
  await live.locator('video').focus();
  await channel('ChannelDown');
  await live.locator('input').focus();
  await channel('ChannelUp');
  await live.keyboard.press('1');
  assert.equal(await live.locator('input').inputValue(), '1');
  await live.evaluate(() => { document.querySelector('video').focus(); location.hash = 'live-test'; });
  await channel('ChannelUp');
  await live.evaluate(() => { location.hash = 'live'; document.querySelector('main').hidden = true; });
  await channel('ChannelDown');
  await live.evaluate(() => { document.querySelector('main').hidden = false; document.querySelector('section').remove(); });
  await channel('ChannelUp');
  assert.deepEqual(await live.evaluate(() => window.channels), [['ChannelUp', 'BUTTON', true], ['ChannelDown', 'VIDEO', true]]);
  console.log('PASS Android TV live channel keys, held Enter, text input and navigation isolation');
} finally {
  await browser.close();
}
