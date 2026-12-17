// Load before the player on older Android WebViews. Keep this script usable
// by Chromium 66 itself, and leave all native implementations in place.
(function () {
  'use strict';
  function provide(target, key, method) {
    if (typeof target[key] !== 'function') {
      Object.defineProperty(target, key, { value: method, configurable: true, writable: true });
    }
  }

  provide(Element.prototype, 'replaceChildren', function (...children) {
    // move existing nodes before clearing their parent (e.g. filter buttons).
    const fragment = document.createDocumentFragment();
    fragment.append(...children);
    this.textContent = '';
    this.appendChild(fragment);
  });

  provide(Object, 'hasOwn', function (value, key) {
    return Object.prototype.hasOwnProperty.call(value, key);
  });
  provide(Object, 'fromEntries', function (entries) {
    const result = {};
    for (const [key, value] of entries) {
      Object.defineProperty(result, key, { value, enumerable: true, writable: true, configurable: true });
    }
    return result;
  });

  provide(Array.prototype, 'at', function (index) {
    const i = Math.trunc(index) || 0;
    const pos = i < 0 ? this.length + i : i;
    return pos >= 0 && pos < this.length ? this[pos] : undefined;
  });
  function collect(result, item, depth) {
    if (depth > 0 && Array.isArray(item)) item.forEach(child => collect(result, child, depth - 1));
    else result.push(item);
  }
  provide(Array.prototype, 'flat', function (depth = 1) {
    const out = [];
    collect(out, this, 1 + Math.max(0, Math.trunc(depth) || 0));
    return out;
  });
  provide(Array.prototype, 'flatMap', function (mapper, context) {
    const out = [];
    this.forEach((value, i, list) => collect(out, mapper.call(context, value, i, list), 1));
    return out;
  });
  provide(String.prototype, 'replaceAll', function (pattern, replacement) {
    if (pattern instanceof RegExp) {
      if (!pattern.global) throw new TypeError('replaceAll requires a global RegExp');
      return this.replace(pattern, replacement);
    }
    return this.replace(new RegExp(String(pattern).replace(/[.*+?^\${}()|[\]\\]/g, '\\$&'), 'g'), replacement);
  });

  // Old File objects lack both methods. Response reads the Blob locally.
  provide(Blob.prototype, 'arrayBuffer', function () { return new Response(this).arrayBuffer(); });
  provide(Blob.prototype, 'text', function () { return new Response(this).text(); });

  // Keep the entire player (video, subtitles and remote controls) fullscreen.
  // Some devices dispatch the prefixed exit event only on the document.
  if (!('fullscreenElement' in document) && 'webkitFullscreenElement' in document &&
      Element.prototype.webkitRequestFullscreen && document.webkitExitFullscreen) {
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true, get() { return document.webkitFullscreenElement; }
    });
    provide(Element.prototype, 'requestFullscreen', async function () {
      return this.webkitRequestFullscreen();
    });
    provide(document, 'exitFullscreen', async function () {
      return this.webkitExitFullscreen();
    });
    let last = document.fullscreenElement;
    document.addEventListener('webkitfullscreenchange', () => {
      const current = document.fullscreenElement;
      const frame = current || last;
      last = current;
      if (frame) frame.dispatchEvent(new Event('fullscreenchange', { bubbles: true }));
    });
  }
})();
