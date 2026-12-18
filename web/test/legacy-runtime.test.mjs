import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { legacyBundle } from '../build-legacy.mjs';

const runtime = readFileSync(new URL('../public/legacy-runtime.js', import.meta.url), 'utf8');

test('the TV bundle shipped by the server and APK includes the current player', async () => {
  const actual = readFileSync(new URL('../public/app-legacy.js', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  assert.ok(actual === await legacyBundle(), 'Regenerate the WebView build with npm run build:legacy');
});

test('boot loads one compatible entry point and offers recovery if a script fails', () => {
  const boot = readFileSync(new URL('../public/boot.js', import.meta.url), 'utf8');
  for (const old of [true, false]) {
    let script, listener, deadline, removed = false;
    const status = { dataset: {}, querySelector: () => ({ focus() {} }), remove() { removed = true; } };
    const views = { 'login-view': { hidden: true }, 'app-view': { hidden: true }, 'boot-status': status };
    const page = createContext({
      document: { getElementById: name => views[name], createElement: () => ({}), head: { appendChild(s) { script = s; } } },
      setTimeout(fn) { deadline = fn; }, clearTimeout() {},
      MutationObserver: class { constructor(fn) { listener = fn; } observe() {} disconnect() {} },
    });
    runInContext('class Element { replaceChildren() {} }' + (old ? 'delete Object.hasOwn' : ''), page);
    runInContext(boot, page);
    assert.equal(script.src, old ? '/app-legacy.js?v=4' : '/app.js?v=4');
    assert.equal(script.type, old ? undefined : 'module');
    if (old) script.onerror(); else deadline();
    assert.equal(status.dataset.failed, 'true');
    views['login-view'].hidden = false;
    listener();
    assert.ok(removed, 'a late successful response dismisses the notice');
  }
});

function webview() {
  const page = createContext({ Event, EventTarget, Response, NativeBlob: Blob });
  runInContext(`
    delete Array.prototype.at;
    delete Array.prototype.flat;
    delete Array.prototype.flatMap;
    delete String.prototype.replaceAll;
    delete Object.hasOwn;
    delete Object.fromEntries;
    class Blob extends NativeBlob {}
    Blob.prototype.text = Blob.prototype.arrayBuffer = undefined;
    const document = Object.assign(new EventTarget(), {
      createDocumentFragment() { return { append(...children) { this.children = children; } }; },
      webkitFullscreenElement: null,
      webkitExitFullscreen() {
        this.webkitFullscreenElement = null;
        this.dispatchEvent(new Event('webkitfullscreenchange'));
      }
    });
    class Element extends EventTarget {
      appendChild(fragment) { this.children = fragment.children; }
      webkitRequestFullscreen() {
        document.webkitFullscreenElement = this;
        document.dispatchEvent(new Event('webkitfullscreenchange'));
      }
    }
  `, page);
  runInContext(runtime, page);
  return script => runInContext(script, page);
}

test('older TV WebViews can draw lists, access catalog IDs and read local subtitle files', async () => {
  const run = webview();
  assert.equal(run(`
    const row = new Element(), first = new Element();
    row.replaceChildren(first, '影片');
    row.children[0] === first && row.children[1] === '影片'
  `), true);
  assert.equal(run('row.replaceChildren(); row.children.length'), 0);
  assert.equal(run("['tmdb','movie','51'].at(-1)"), '51');
  assert.equal(run("[[1],,[2,[3]]].flat(2).flatMap(n => [n,n]).join('')"), '112233');
  assert.equal(run("'a{url}.{url}'.replaceAll('{url}', '查询').replaceAll('.', '-')"), 'a查询-查询');
  assert.equal(run("Object.hasOwn(Object.fromEntries([['__proto__', 2]]), '__proto__')"), true);
  assert.equal(run("Object.keys(Array.prototype).includes('flat')"), false);
  assert.equal(await run("new Blob(['中文']).text()"), '中文');
  assert.equal((await run("new Blob(['中文']).arrayBuffer()")).byteLength, 6);
});

test('prefixed fullscreen dispatches enter and exit to the same player and exposes promises', async () => {
  const run = webview();
  run(`
    const player = new Element(), changes = [];
    player.addEventListener('fullscreenchange', () => changes.push(document.fullscreenElement === player));
  `);
  await run('player.requestFullscreen().then(() => {})');
  await run('document.exitFullscreen().catch(() => {})');
  assert.equal(run("changes.join(',')"), 'true,false');
});

test('existing methods and standard fullscreen are preserved', () => {
  const native = () => 'native';
  class Element { requestFullscreen = native; }
  Element.prototype.replaceChildren = native;
  const document = { fullscreenElement: null, exitFullscreen: native };
  const page = createContext({ document, Element, Blob });
  runInContext('const flat = Array.prototype.flat, hasOwn = Object.hasOwn;', page);
  runInContext(runtime, page);
  assert.equal(runInContext('flat === Array.prototype.flat && hasOwn === Object.hasOwn', page), true);
  assert.equal(Element.prototype.replaceChildren, native);
  assert.equal(document.exitFullscreen, native);
  assert.equal(new Element().requestFullscreen, native);
});
