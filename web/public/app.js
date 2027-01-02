const $ = (selector, root = document) => root.querySelector(selector);
const content = $('#content');
let config = { platforms: [], parsers: [], sources: [], subscriptions: [], liveSources: [], showAdult: false };
let library = { favorites: [], history: [] };
let lastSearch = { q: '', groups: [] };
let browseGroups = [];
let homePage;
const homePositions = new Map();
const collectionPages = { recent: 1, favorites: 1 };
function clearHome() {
  homePage = undefined;
  homePositions.clear();
  collectionPages.recent = collectionPages.favorites = 1;
  browseGroups = [];
}
let quarkLibraryHash = '#quark';
let quarkLibraryPage;
const tabLabels = { home: '返回首页列表', quark: '返回夸克影院', search: '返回搜索结果', favorites: '返回收藏列表', history: '返回观看记录' };
const tabMemory = new Map();
let activeTab, lastContentFocus;
let quarkCatalogWatch;
const quarkCategories = { movie: '电影', tv: '电视剧', anime: '动漫', variety: '综艺', 'motion-comic': '动态漫 / AI 漫剧' };
let openingItem = null;
let detail = null;
let detailTarget = null;
let player = null;
let hls = null;
let hlsScriptPromise;
let routeVersion = 0;
let playVersion = 0;
let toastTimer;
let historyQueue = Promise.resolve();
let quarkProgressQueue = Promise.resolve();
// A pagehide keepalive can reach the server before earlier queued requests.
// Order writes from this document without comparing device clocks or positions.
const progressPage = window.crypto?.getRandomValues
  ? Array.from(window.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('') : '';
let progressSequence = 0;
function progressWrite(body) {
  return progressPage ? { ...body, writeOrder: { page: progressPage, sequence: ++progressSequence } } : body;
}
let importWarnings = [];
const openSettingsSections = new Set();
const defaultPreferences = { introSeconds: 0, outroSeconds: 0, autoNext: true, speed: 1, danmakuEnabled: true, danmakuRows: 1, skipAds: false, adRanges: [] };
const householdKey = '@vipvideo/household';
const playbackRates = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];
const sourceSuccess = new Map();
const playabilityCache = new Map();
let verificationActive = 0;
const verificationQueue = [];
const resourceSnapshots = new Map();
const resourceRequests = new Map();
let liveSnapshot, livePosition, reloadLiveList, liveRemote;
const liveTvLines = new Map();
const liveDirectoryKey = 'vipvideo-live-directory-v3';
const managedIptv = () => config.liveSources?.length === 1 && config.liveSources[0].id === 'iptv-manager';
const iptvKeys = { favorites: 'vipvideo-iptv-favorites', recent: 'vipvideo-iptv-recent', resume: 'vipvideo-iptv-resume' };
function iptvSavedIds(key) {
  try {
    const ids = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(ids)) return ids.filter(id => typeof id === 'string');
  } catch { /* local storage can be disabled on a TV */ }
  return [];
}
function iptvResumeEnabled() {
  try { return localStorage.getItem(iptvKeys.resume) === '1'; } catch { return false; }
}
function clearLiveDirectory() {
  liveTvLines.clear();
  liveSnapshot = livePosition = undefined;
  try { sessionStorage.removeItem(liveDirectoryKey); } catch {}
}

// Use a cache tag so the session never stores the playlist or streaming URLs.
function liveSourceTag(sources) {
  let tag = 0;
  for (let i = 0; i < sources.length; i++) tag = Math.imul(tag, 31) + sources.charCodeAt(i) | 0;
  return tag;
}

function loadLiveDirectory(sources) {
  if (liveSnapshot?.sources === sources) return liveSnapshot.data;
  try {
    const saved = JSON.parse(sessionStorage.getItem(liveDirectoryKey));
    if (!saved || saved.tag !== liveSourceTag(sources) || Date.now() - saved.at > 86400000 ||
        !Array.isArray(saved.channels) || !saved.channels.every(c => typeof c?.id === 'string' && Array.isArray(c.streams) &&
          c.streams.every(s => typeof s?.id === 'string' && !s.url && !s.playbackUrl))) return;
    if (Date.now() - saved.at > 6 * 3600000) {
      for (const channel of saved.channels) for (const stream of channel.streams) stream.status = 'unknown';
    }
    return { channels: saved.channels };
  } catch { return; }
}

function saveLiveDirectory(sources, data) {
  const previous = liveSnapshot;
  liveSnapshot = { sources, data, at: Date.now() };
  if (previous?.sources === sources && previous.savedAt && Date.now() - previous.savedAt < 5000) {
    liveSnapshot.savedAt = previous.savedAt;
    return;
  }
  try {
    const channels = data.channels.map(({ id, name, category, group, groups, number, preferredLine, streams }) => ({
      id, name, category, group, groups, number, preferredLine,
      streams: streams.map(({ id, name, channelName, group, type, status, quality, metrics, programFeed, stationFeed, penalized }) =>
        ({ id, name, channelName, group, type, status, quality, metrics, programFeed, stationFeed, penalized })),
    }));
    sessionStorage.setItem(liveDirectoryKey, JSON.stringify({ tag: liveSourceTag(sources), at: liveSnapshot.at, channels }));
    liveSnapshot.savedAt = liveSnapshot.at;
  } catch { /* The in-memory directory still works when storage is disabled or full. */ }
}
let resourceVersion = 0;
const haquProjector = /\bVIPVideoHaQuK2Pro\b/.test(navigator.userAgent);
// Match the Android client's legacy WebView cutoff. Keep ordinary browsers on their existing path.
const legacyTvWebView = /\bVIPVideoWebTV\b/.test(navigator.userAgent) && Number(/Chrome\/(\d+)\./.exec(navigator.userAgent)?.[1]) < 93;
const automaticTv = /VIPVideoWebTV|Android TV|GoogleTV|SMART-TV|SmartTV|HbbTV|NetCast/i.test(navigator.userAgent) || document.documentElement.dataset.tv === 'true';
let tvPreference = 'auto';
try { const saved = localStorage.getItem('vipvideo-tv-mode'); if (['auto', 'tv', 'standard'].includes(saved)) tvPreference = saved; } catch {}
let tvMode = false, tvRoutePending = false, tvQuarkPicker, tvNumberEdit;
const tvFocusHistory = new Map();
window.__vipTvFocus = true; // The page owns TV navigation; older APKs must not install a second handler.
function applyTvMode() {
  tvMode = haquProjector || tvPreference === 'tv' || tvPreference === 'auto' && automaticTv;
  document.documentElement.dataset.tv = String(tvMode);
}
applyTvMode();

function tvControls(root = document) {
  return [...root.querySelectorAll('a[href],button,input,select,textarea,summary,video[controls],[tabindex]')].filter(element => (!document.fullscreenElement || document.fullscreenElement.contains(element)) && element.tabIndex >= 0 && !element.disabled && !element.closest('[hidden],[inert],[aria-hidden="true"],details:not([open]) > :not(summary)') && element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden');
}
function tvFocusKey(element) {
  return `${element.closest('[data-focus-scope]')?.dataset.focusScope || ''}:${element.tagName}:${element.getAttribute('aria-label') || element.id || element.getAttribute('href') || element.textContent.trim().slice(0, 120)}`;
}
function revealTvShelfCard(card) {
  const row = card?.closest('.tv-shelf .poster-grid');
  if (!row) return;
  // Some TV WebViews leave partially visible cards clipped after scrollIntoView.
  const bounds = row.getBoundingClientRect(), rect = card.getBoundingClientRect();
  const left = Math.max(0, bounds.left) + 9, right = Math.min(innerWidth, bounds.right) - 9;
  if (rect.left < left) row.scrollLeft += Math.floor(rect.left - left);
  else if (rect.right > right) row.scrollLeft += Math.ceil(rect.right - right);
}
function tvAim(element) {
  if (!element) return;
  element.focus({ preventScroll: true });
  const card = element.matches('.poster-link') && element.closest('.media-card');
  (card || element).scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (card) revealTvShelfCard(card);
  tvRoutePending = false;
}
function tvFocusRoute(final = false) {
  if (!tvMode || tvQuarkPicker || tvNumberEdit || $('#app-view').hidden) return;
  if (liveRemote && !document.fullscreenElement && document.activeElement?.matches('nav a[href="#live"]') && liveRemote.focusList()) return;
  const controls = tvControls(content), saved = tvFocusHistory.get(location.hash);
  if (!controls.length && !final) return;
  let target = saved && controls.find(element => tvFocusKey(element) === saved.key);
  if (saved && !target && !final && !document.fullscreenElement) return;
  target ||= controls.find(element => element.matches('.tv-catalog .category-tabs .selected'))
    || saved && controls[saved.index]
    || controls.find(element => element.matches('video,.poster-link,.channel-card,.quark-ready .primary,.quark-saved-file > button'))
    || controls.find(element => element.matches('.quark-episode-choice .tv-quark-trigger,.detail-actions .primary'))
    || controls[0] || tvControls().find(element => element.matches('nav a[aria-current="page"]'));
  tvAim(target);
}
document.addEventListener('focusin', event => {
  if (!content.contains(event.target)) return;
  lastContentFocus = event.target;
  // Live keeps its own channel ID and scroll offset. Measuring the entire
  // directory here would force a layout for every remote key press.
  if (!tvMode || event.target.closest('.live-page')) return;
  const poster = event.target.matches('.tv-catalog .poster-link');
  const index = poster ? undefined : tvControls(content).indexOf(event.target);
  if (index === -1) return;
  tvFocusHistory.set(location.hash, { key: tvFocusKey(event.target), index });
  if (tvFocusHistory.size > 24) tvFocusHistory.delete(tvFocusHistory.keys().next().value);
});
new MutationObserver(() => {
  if (tvNumberEdit && !tvNumberEdit.input.isConnected) tvNumberEdit.close(false);
  if (tvQuarkPicker && !tvQuarkPicker.trigger.isConnected) tvQuarkPicker.close(false);
  if (tvRoutePending) tvFocusRoute();
  else if (tvMode && document.activeElement === document.body) tvFocusRoute(true);
}).observe(content, { childList: true, subtree: true });

// Native select dialogs are not consistently reachable with Android TV remotes.
// Keep the select as the source of truth, and commit only on explicit confirmation.
function mountTvQuarkChoice(select, title) {
  if (!tvMode) return;
  const trigger = button('', () => openTvPicker(select, trigger, title), 'button tv-quark-trigger');
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');
  select.hidden = true;
  select.after(trigger);
  function sync() {
    const text = select.options[select.selectedIndex]?.textContent || title;
    trigger.textContent = text;
    trigger.setAttribute('aria-label', title + '，' + text);
    trigger.disabled = select.disabled || !select.options.length;
    if (tvQuarkPicker?.trigger === trigger) tvQuarkPicker.refresh();
  }
  select.addEventListener('change', sync);
  new MutationObserver(sync).observe(select, { childList: true, attributes: true, attributeFilter: ['disabled'] });
  sync();
}

// Regular selects keep their own label, value, disabled/hidden state and focus.
// Only Quark's async selectors have a separate trigger and a blank placeholder.
function openTvPicker(select, trigger = select, title = '选择' + (select.getAttribute('aria-label') || '选项')) {
  if (tvQuarkPicker || !trigger.isConnected || trigger.disabled) return;
  const shade = node('div', undefined, 'tv-quark-picker');
  if (trigger.closest('.quark-episode-choice')) shade.classList.add('tv-quark-episodes');
  if (trigger === select) shade.classList.add('tv-choice-dialog');
  shade.setAttribute('role', 'dialog');
  shade.setAttribute('aria-modal', 'true');
  shade.setAttribute('aria-label', title);
  const panel = node('section'), heading = node('header'), position = node('span');
  const list = node('div', undefined, 'tv-quark-list');
  heading.append(node('strong', title), position);
  panel.append(heading, list, node('p', '↑ ↓ 选择　 ← → 翻页　 确定应用　 返回取消'));
  shade.append(panel);
  const owner = document.fullscreenElement || document.body;
  const watcher = new MutationObserver(refresh);
  let items = [], index = 0;
  const available = option => !option.disabled && !option.hidden && (trigger === select || option.value !== '');
  function close(restore = true) {
    if (tvQuarkPicker?.trigger !== trigger) return;
    watcher.disconnect();
    document.removeEventListener('fullscreenchange', closeOnFullscreen);
    tvQuarkPicker = undefined;
    shade.remove();
    trigger.setAttribute('aria-expanded', 'false');
    if (restore && trigger.isConnected) {
      if (!trigger.disabled && trigger.getClientRects().length) tvAim(trigger);
      else if (trigger.closest('.player-frame')) tvAim(player?.video);
    }
  }
  function closeOnFullscreen() { if ((document.fullscreenElement || document.body) !== owner) close(); }
  function commit(value) {
    if (!trigger.isConnected || select.disabled || !Array.from(select.options).some(option => option.value === value && available(option))) {
      close(); return;
    }
    close();
    if (select.value === value) return;
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function aim(next) {
    index = Math.max(0, Math.min(next, items.length - 1));
    position.textContent = (index + 1) + ' / ' + items.length;
    items[index].focus({ preventScroll: true });
    items[index].scrollIntoView({ block: 'nearest' });
  }
  function refresh() {
    const highlighted = items[index]?.dataset.value;
    const options = Array.from(select.options).filter(available);
    const next = options.findIndex(option => option.value === (highlighted ?? select.value));
    // Search polling can re-order or withdraw a share while the list is open.
    if (!trigger.isConnected || trigger.hidden || select.disabled || !options.length || (highlighted !== undefined && next < 0)) { close(); return; }
    items = options.map(option => {
      const item = button(option.textContent, () => commit(option.value), 'tv-quark-option');
      item.dataset.value = option.value;
      item.setAttribute('aria-pressed', String(option.selected));
      return item;
    });
    list.replaceChildren(...items);
    aim(next);
  }
  function keydown(event) {
    const key = event.key;
    event.preventDefault(); event.stopPropagation();
    if (['Escape', 'BrowserBack', 'GoBack', 'Backspace'].includes(key)) return close();
    if (['Enter', 'Select', ' '].includes(key)) {
      if (!event.repeat) items[index].click();
      return;
    }
    const page = Math.max(1, Math.floor((list.clientHeight - 1) / (items[index].offsetHeight + 7)));
    const delta = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -page, ArrowRight: page, PageUp: -page, PageDown: page, Home: -index, End: items.length, Tab: event.shiftKey ? -1 : 1 };
    if (Number.isFinite(delta[key])) aim(index + delta[key]);
  }
  shade.addEventListener('click', event => { if (event.target === shade) close(); });
  tvQuarkPicker = { trigger, close, refresh, keydown };
  trigger.setAttribute('aria-expanded', 'true');
  owner.append(shade);
  document.addEventListener('fullscreenchange', closeOnFullscreen);
  if (trigger === select) watcher.observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'hidden'] });
  refresh();
}

// Follow the visual order inside the Quark panel, including rows where the
// play button is horizontally far from the disclosure and the file name.
function moveQuarkFocus(key, current, candidates) {
  const panel = $('#quark-resources');
  if (!panel) return false;
  const episode = $('.quark-episode-choice .tv-quark-trigger');
  const actions = $('.detail-actions');
  const header = current === episode || actions?.contains(current);
  if (!header && !panel.contains(current)) return false;
  const rows = [];
  for (const control of candidates) {
    if (!panel.contains(control)) continue;
    const group = control.closest('.quark-saved-file,.quark-actions,.settings-actions,.quark-ready') || control;
    if (rows[rows.length - 1]?.group !== group) rows.push({ group, controls: [] });
    rows[rows.length - 1].controls.push(control);
  }
  const index = rows.findIndex(row => row.controls.includes(current));
  const step = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1;
  let target;
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    if (header || index < 0) return false;
    const row = rows[index].controls;
    target = row[row.indexOf(current) + step];
    if (!target && !current.closest('.quark-choices')) return false;
  } else if (header) {
    if (step < 0 && current !== episode) return false;
    if (step < 0) target = tvControls(actions)[0];
    else if (episode && current !== episode) target = episode;
  }
  if (!target && index === 0 && step < 0) target = episode || tvControls(actions)[0];
  const next = rows[index + step]?.controls;
  target ||= next?.find(el => el.matches('.quark-saved-file > button')) || next?.[0];
  // Don't skip directly to an external link while the next control is loading.
  if (step > 0 && target?.matches('a[target="_blank"]') &&
      (current.matches('.quark-discovery > summary') && current.parentElement.getAttribute('aria-busy') === 'true'
        || current.matches('.quark-choice .tv-quark-trigger') && $('.quark-choice[aria-busy="true"]', panel))) return true;
  if (!target) return false;
  tvAim(target);
  return true;
}

// Shelves scroll independently. Follow the film order rather than the
// distance to off-screen buttons and the position of the "view all" link.
function moveTvShelf(key, current, catalog, nav) {
  const shelf = current.closest('.tv-shelf');
  const row = $('.poster-grid', shelf);
  const card = current.closest('.media-card');
  if (key === 'ArrowLeft') {
    const previous = card ? card.previousElementSibling : row.lastElementChild;
    return tvAim(previous ? $('.poster-link', previous) : nav);
  }
  if (key === 'ArrowRight') {
    if (!card) return;
    const next = card.nextElementSibling;
    return tvAim(next ? $('.poster-link', next) : $('.section-heading a,.section-heading button', shelf));
  }
  const up = key === 'ArrowUp';
  const adjacent = up ? shelf.previousElementSibling : shelf.nextElementSibling;
  if (adjacent?.matches('.tv-shelf')) {
    const items = $('.poster-grid', adjacent).children;
    const index = card ? Array.prototype.indexOf.call(row.children, card) : 0;
    return tvAim($('.poster-link', items[Math.min(index, items.length - 1)]));
  }
  if (up) return tvAim($('.tv-filter-panel:not([hidden]) .tv-filter-done', catalog) || $('.category-tabs .selected', catalog));
  const listing = $('#browse-results', catalog);
  tvAim($('.poster-link', listing) || tvControls(listing)[0]);
}

function moveTvFocus(key, current) {
  const horizontal = key === 'ArrowLeft' || key === 'ArrowRight';
  const step = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1;
  const nav = $('nav a.active') || $('nav a');
  if (current.matches('.sidebar nav a')) {
    if (key === 'ArrowRight') {
      if (current.hash === '#live' && !liveRemote) current.click();
      else tvFocusRoute(true);
    }
    else if (!horizontal) {
      const links = tvControls(current.closest('nav'));
      tvAim(links[links.indexOf(current) + step]);
    }
    return;
  }
  const catalog = current.closest('.tv-catalog');
  if (catalog && current.closest('.tv-shelf')) return moveTvShelf(key, current, catalog, nav);
  const candidates = catalog ? null : tvControls();
  if (candidates && !candidates.includes(current)) { tvFocusRoute(true); return; }
  if (!catalog && moveQuarkFocus(key, current, candidates)) return;
  if (key === 'ArrowUp' && current.closest('#content > .settings-actions')) return tvAim($('#logout'));
  const prefs = current.closest('.playback-settings[open]');
  if (prefs) {
    // The checkbox glyphs and the wide inputs are offset within the same
    // two-column grid. Follow the form rows instead of their hit boxes.
    const fields = tvControls($('.playback-fields', prefs));
    const columns = innerWidth <= 640 ? 1 : 2;
    const rows = [[$('summary', prefs)], [$('select', prefs)]];
    for (let i = 0; i < fields.length; i += columns) rows.push(fields.slice(i, i + columns));
    const actions = tvControls($('.playback-actions', prefs));
    if (actions.length) rows.push(actions);
    const index = rows.findIndex(row => row.includes(current));
    if (index >= 0) {
      const col = rows[index].indexOf(current), next = rows[index + step];
      if (horizontal) return tvAim(rows[index][col + step] || (step < 0 && nav));
      if (next) return tvAim(next[col] || next[0]);
      if (index === 1 && step > 0) return; // still fetching saved preferences
    }
  }
  if (key === 'ArrowLeft' && current.closest('.episode-panel')) {
    const row = current.closest('.line-tabs,.episode-grid,.live-category-tabs,.channel-list');
    const first = row && tvControls(row)[0];
    if (first && Math.abs(first.getBoundingClientRect().left - current.getBoundingClientRect().left) < 2 && player?.video) {
      player.showFilmControls?.(true);
      return tvAim(player.video);
    }
  }
  if (catalog) {
    const tabs = $('.browse-controls', catalog), toggle = $('.tv-filter-toggle', catalog);
    const panel = $('.tv-filter-panel', catalog);
    const first = $('.poster-link', catalog);
    if (tabs.contains(current)) {
      if (horizontal) {
        const row = tvControls(tabs);
        return tvAim(row[row.indexOf(current) + step] || (step < 0 && nav));
      }
      if (step < 0) return tvAim($('.quark-search-form input', catalog) || $('#logout'));
      if (!panel.hidden) return tvAim(tvControls(panel)[0]);
      if (first) return tvAim(first);
    }
    if (panel.contains(current)) {
      const group = current.closest('.quark-filter-group');
      if (current.matches('select') && horizontal) return;
      if (group && horizontal) {
        const choices = tvControls(group);
        return tvAim(choices[choices.indexOf(current) + step]);
      }
      if (!horizontal && (group || current.matches('select,.tv-filter-done'))) {
        const rows = [...panel.querySelectorAll('.quark-filter-group,select,.tv-filter-done')];
        const next = rows[rows.indexOf(group || current) + step];
        if (next?.matches('.quark-filter-group')) return tvAim($('[aria-pressed="true"]', next) || $('button', next));
        if (next || group) return tvAim(next || toggle);
        if (step > 0) return current.click();
      }
    }
    if (current.matches('.poster-link')) {
      const card = current.closest('.media-card'), grid = card.parentElement;
      if (horizontal) {
        const next = step < 0 ? card.previousElementSibling : card.nextElementSibling;
        if (next && next.offsetTop === card.offsetTop) return tvAim($('.poster-link', next));
        return step < 0 ? tvAim(nav) : undefined;
      }
      const seasons = $('.card-seasons summary', card);
      if (step > 0 && seasons) return tvAim(seasons);
      const columns = getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length;
      const cards = grid.children, index = Array.prototype.indexOf.call(cards, card);
      if (step < 0 && index < columns) {
        const shelves = catalog.querySelectorAll('.tv-shelf');
        if (shelves.length) return tvAim($('.poster-link', shelves[shelves.length - 1]));
        return tvAim(panel.hidden ? $('.selected', tabs) : $('.tv-filter-done', panel));
      }
      if (step < 0 || index - index % columns + columns < cards.length) {
        return tvAim($('.poster-link', cards[Math.min(index + columns * step, cards.length - 1)]));
      }
      const pager = $('.quark-pagination:not(.quark-pagination-top):not([hidden])', catalog);
      const buttons = pager && tvControls(pager);
      if (buttons?.length) return tvAim(buttons[buttons.length - 1]);
    }
  }
  if (key === 'ArrowDown' && current.closest('.library-search')) {
    // The small remove buttons sit higher than each poster's centre.
    // Enter results on a play target, never on a destructive action.
    const first = candidates.find(el => el.matches('.library-page .poster-link,.library-page .link-history-item button:first-of-type'));
    if (first) { first.focus(); tvRoutePending = false; return; }
  }
  // Keep the main grid on play targets. Up explicitly enters the current
  // poster's remove action, then a second Up continues to the preceding row.
  const libraryCard = current.closest('.library-page .media-card');
  if (libraryCard) {
    if (key === 'ArrowUp' && current.matches('.poster-link')) return tvAim($('.card-delete', libraryCard));
    if (key === 'ArrowDown' && current.matches('.card-delete')) return tvAim($('.poster-link', libraryCard));
  }
  const rect = current.getBoundingClientRect(), x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
  let best, score = Infinity;
  for (const candidate of candidates || tvControls()) {
    if (candidate === current || candidate.matches('.library-page .card-delete') ||
        libraryCard && libraryCard.contains(candidate)) continue;
    const box = candidate.getBoundingClientRect(), dx = box.left + box.width / 2 - x, dy = box.top + box.height / 2 - y;
    const primary = key === 'ArrowRight' ? dx : key === 'ArrowLeft' ? -dx : key === 'ArrowDown' ? dy : -dy;
    if (primary <= 3) continue;
    const overlap = horizontal ? box.bottom > rect.top && box.top < rect.bottom : box.right > rect.left && box.left < rect.right;
    const distance = primary + (overlap ? 0 : Math.abs(horizontal ? dy : dx) * 3 + 10000);
    if (distance < score) { score = distance; best = candidate; }
  }
  if (best?.matches('.sidebar nav a')) best = nav;
  tvAim(best);
  tvRoutePending = false;
}

function resourceKey(path) { return `${resourceVersion}:${path}`; }

function resourceSnapshot(path) {
  const saved = resourceSnapshots.get(resourceKey(path));
  return saved && Date.now() - saved.at < 30000 ? saved.data : null;
}

function resourceRequest(path, force = false, resume = false) {
  const key = resourceKey(path), saved = resourceSnapshot(path);
  if (!force && saved && saved.complete !== false) return Promise.resolve(saved);
  if (resourceRequests.has(key)) return resourceRequests.get(key);
  const request = api(resume ? `${path}&resume=1` : path).then(data => {
    // Older servers can report all sources quarantined as a completed, empty
    // page with no failures. Revisiting an empty list must check the server.
    if (data.groups?.length || data.cachedMatches?.length) {
      resourceSnapshots.set(key, { at: Date.now(), data });
      if (resourceSnapshots.size > 24) resourceSnapshots.delete(resourceSnapshots.keys().next().value);
    } else resourceSnapshots.delete(key);
    return data;
  }).finally(() => resourceRequests.delete(key));
  resourceRequests.set(key, request); return request;
}

async function progressiveResults(path, valid, draw, force = false, resume = false) {
  let data;
  do {
    try { data = await resourceRequest(path, force, resume); }
    catch (error) {
      if (error.status === 409 && valid()) {
        const latest = await api('/api/config');
        if (valid() && !applyConfig(latest)) void renderRoute();
        return null;
      }
      throw error;
    }
    if (!valid()) return null;
    resume = false;
    draw(data); content.setAttribute('aria-busy', 'false');
    if (data.complete !== false) break;
    await new Promise(resolve => setTimeout(resolve, 1000));
    force = true;
  } while (valid());
  return data;
}

function pendingSources(data) {
  const pending = data.pendingSources || [];
  return `${pending.length ? `${pending.length} 个影视源` : '其他影视源'}仍在加载…`;
}

function ensureHls() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (hlsScriptPromise) return hlsScriptPromise;
  hlsScriptPromise = new Promise((resolve, reject) => {
    const script = node('script'); script.src = '/vendor/hls.min.js'; script.async = true;
    const timer = setTimeout(() => { script.remove(); hlsScriptPromise = null; reject(new Error('播放器组件加载超时，请刷新后重试。')); }, 15000);
    script.onload = () => { clearTimeout(timer); if (window.Hls) resolve(window.Hls); else { script.remove(); hlsScriptPromise = null; reject(new Error('播放器组件未能初始化，请刷新后重试。')); } };
    script.onerror = () => { clearTimeout(timer); script.remove(); hlsScriptPromise = null; reject(new Error('播放器组件加载失败，请刷新后重试。')); };
    document.head.append(script);
  });
  return hlsScriptPromise;
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(text, action, className = 'button') {
  const element = node('button', text, className);
  element.type = 'button';
  element.addEventListener('click', action);
  return element;
}

function httpUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function mediaUrl(value) {
  try { return typeof value === 'string' ? httpUrl(new URL(value, location.origin).href) : null; }
  catch { return null; }
}

function notify(message, error = false) {
  const toast = $('#toast');
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.className = `toast${error ? ' error' : ''}`;
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4500);
}

async function api(path, options = {}) {
  const sourcesAtRequest = /^\/api\/(?:search|browse)\?/.test(path) ? JSON.stringify(config.sources) : null;
  const controller = new AbortController(), abort = () => controller.abort(options.signal.reason);
  const timer = setTimeout(() => controller.abort(new DOMException('请求超时', 'TimeoutError')), options.timeoutMs || 45000);
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    const response = await fetch(path, {
      method: options.method || 'GET', credentials: 'same-origin', signal: controller.signal,
      headers: { Accept: 'application/json', ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options.keepalive ? { keepalive: true } : {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 401 && data.quarkAuth !== true && !path.includes('/auth/login')) showLogin();
      const error = new Error(data.error || data.message || `请求失败（${response.status}）`);
      error.status = response.status;
      if (data.code === 'TRANSCODE_INPUT_NOT_SEEKABLE') error.code = data.code;
      error.adultHidden = response.status === 403 && error.message.includes('三级内容已隐藏');
      if (error.adultHidden) applyConfig(await api('/api/config'));
      throw error;
    }
    if (sourcesAtRequest !== null && sourcesAtRequest === JSON.stringify(config.sources)) {
      const failed = new Set((data.failedSources || []).map(source => source.source));
      for (const source of failed) sourceSuccess.delete(source);
      for (const group of data.groups || []) for (const item of group.items || []) if (!failed.has(item.source)) sourceSuccess.set(item.source, Date.now());
    }
    return data;
  } finally { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); }
}

const validCatalogCount = count => Number.isSafeInteger(count) && count >= 0;
const catalogCount = count => count.toLocaleString('zh-CN');
const quarkCatalogCountLabel = data => `已收录 ${catalogCount(data.counts.movie)} 部电影 · 共 ${catalogCount(data.total)} 部`;

function watchQuarkCatalogStatus(valid, draw) {
  if (!valid()) return;
  quarkCatalogWatch?.abort();
  const controller = new AbortController();
  quarkCatalogWatch = controller;
  const current = () => !controller.signal.aborted && valid();
  let last, previous, timer;
  controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  async function refresh() {
    if (!current()) return;
    let available = false;
    try {
      const data = await api('/api/quark/library/status', { signal: controller.signal, timeoutMs: 10000 });
      if (validCatalogCount(data?.total) && validCatalogCount(data?.counts?.movie)) {
        last = data;
        available = true;
      }
    } catch { /* Keep the most recent successful observation visible during temporary failures. */ }
    if (!current()) return;
    const signature = JSON.stringify([last, available]);
    if (signature !== previous) { previous = signature; draw(last, !available); }
    const active = available && (last.douban?.syncing || last.netflix?.syncing || last.expanded?.syncing);
    timer = setTimeout(refresh, active ? 15000 : 60000);
  }
  void refresh();
}

function goto(view, params = {}) {
  const query = new URLSearchParams(params).toString();
  const hash = `#${view}${query ? `?${query}` : ''}`;
  if (location.hash === hash) void renderRoute();
  else location.hash = hash;
}

function section(title, subtitle, action) {
  const wrapper = node('section', undefined, 'section');
  const heading = node('div', undefined, 'section-heading');
  const headingText = node('h2', title);
  if (subtitle) headingText.append(node('small', subtitle));
  heading.append(headingText);
  if (action) heading.append(action);
  wrapper.append(heading);
  return wrapper;
}

function empty(title, message, action) {
  const element = node('div', undefined, 'empty-state');
  element.append(node('h3', title), node('p', message, 'muted'));
  if (action) element.append(action);
  return element;
}

function externalLink(label, url, className = 'button subtle') {
  const element = node('a', label, className);
  const safe = httpUrl(url);
  if (safe) element.href = safe;
  else { element.removeAttribute('href'); element.setAttribute('aria-disabled', 'true'); }
  element.target = '_blank';
  element.rel = 'noopener noreferrer';
  return element;
}

function typeLabel(type) { return type === 'series' ? '剧集' : type === 'movie' ? '电影' : '链接'; }
function sourceName(id) { return id === 'quark-library' ? '夸克影院' : config.sources.find(source => source.id === id)?.name || id || '链接播放'; }
function posterFor(item) {
  if (item.source !== 'quark-library') return httpUrl(item.poster);
  const id = String(item.id ?? '');
  return /^(?:tmdb:(?:movie|tv):)?[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id.split(':').at(-1))) ? new URL(`/api/quark/library/poster?${new URLSearchParams({ id })}`, location.origin).href : null;
}

function fallbackQuarkPoster(item) {
  const address = item.source === 'quark-library' && httpUrl(item.poster);
  if (!address) return;
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.port || url.hash) return;
  if (String(item.id).startsWith('tmdb:')) {
    if (url.hostname === 'image.tmdb.org' && !url.search && /^\/t\/p\/w342\/[a-z0-9_-]+\.(?:jpg|jpeg|png|webp)$/iu.test(url.pathname)) return url.href;
  } else if (/^img[12359]\.doubanio\.com$/u.test(url.hostname) && url.pathname.startsWith('/view/photo/')) return url.href;
}

let nextPosterRetry = 0;

function retryVisibleQuarkPoster(image, src) {
  const onScreen = () => {
    const { width, height, left, top, right, bottom } = image.getBoundingClientRect();
    return image.isConnected && width > 0 && height > 0 && right > 0 && bottom > 0 && left < innerWidth && top < innerHeight;
  };
  const now = performance.now();
  const retryAt = Math.max(nextPosterRetry, now + 600);
  if (!onScreen() || retryAt > now + 3500) return false;
  // Spread retries when the same proxy burst leaves several cards without covers.
  nextPosterRetry = retryAt + 350;
  image.removeAttribute('src');
  setTimeout(() => {
    if (onScreen()) image.src = src;
    else image.remove();
  }, retryAt - now);
  return true;
}

function posterImage(item, src, eager, className) {
  const image = node('img', undefined, className);
  image.alt = ''; image.loading = eager ? 'eager' : 'lazy'; image.decoding = 'async'; image.fetchPriority = eager ? 'high' : 'low'; image.referrerPolicy = 'no-referrer';
  const fallback = fallbackQuarkPoster(item);
  let retried = false;
  image.addEventListener('error', () => {
    if (!retried && fallback && image.src === src) {
      image.src = fallback;
      return;
    }
    if (!retried && item.source === 'quark-library') {
      retried = true;
      if (retryVisibleQuarkPoster(image, src)) return;
    }
    image.remove();
  });
  image.src = src;
  return image;
}
function fieldsOf(item) {
  return { key: item.homeGroup?.key || item.key, title: item.title, year: item.year || '', type: item.type || 'movie', poster: item.poster || '', source: item.source || '', id: String(item.id ?? ''), ...(item.category ? { category: item.category } : {}) };
}

function visibleItem(item) { return config.showAdult === true || item.category !== 'adult'; }

function sameContentCategory(first, second) { return (first.category === 'adult') === (second.category === 'adult'); }

function sameSourceItem(first, second) {
  return first.source === second.source && String(first.id) === String(second.id);
}

function sourceCandidates(target, items) {
  const matching = items.filter(item => visibleItem(item) && sameContentCategory(target, item));
  return matching.filter((item, index) => matching.findIndex(other => sameSourceItem(other, item)) === index);
}

function leaveAdultScreen() {
  routeVersion++; void stopPlayer(); detail = null; detailTarget = null; openingItem = null;
  content.replaceChildren(node('div', '分类显示设置已更新，正在返回电影分类…', 'loading'));
  goto('home', { category: 'movie' }); notify('三级内容已隐藏，已返回电影分类。');
}

function applyConfig(next) {
  const changed = Boolean(config.showAdult) !== Boolean(next.showAdult);
  const sourcesChanged = JSON.stringify(config.sources) !== JSON.stringify(next.sources);
  if (sourcesChanged || changed) { clearTabMemory(); resourceVersion++; sourceSuccess.clear(); playabilityCache.clear(); resourceSnapshots.clear(); }
  if ((liveSnapshot || livePosition) && JSON.stringify(config.liveSources) !== JSON.stringify(next.liveSources)) clearLiveDirectory();
  const adultScreen = detail?.category === 'adult' || detailTarget?.category === 'adult' || openingItem?.category === 'adult' || location.hash.startsWith('#home?') && new URLSearchParams(location.hash.split('?')[1]).get('category') === 'adult';
  const wasManaged = managedIptv();
  config = next;
  if (!wasManaged && managedIptv()) {
    try {
      localStorage.removeItem('vipvideo-live-channel');
      const saved = JSON.parse(sessionStorage.getItem(liveDirectoryKey));
      if (saved && saved.tag !== liveSourceTag(JSON.stringify(config.liveSources))) sessionStorage.removeItem(liveDirectoryKey);
    } catch { /* A denied browser cache must not prevent live playback. */ }
  }
  if (changed) {
    browseGroups = []; lastSearch = { q: '', groups: [] }; openingItem = null;
    if (!config.showAdult && adultScreen) { leaveAdultScreen(); return true; }
  }
  if (sourcesChanged && player?.detail === detail && detail) { detail.verification = null; renderSources(detail, detail.candidates || []); renderEpisodes(detail); }
  return false;
}

function acceptImport(next) {
  importWarnings = (Array.isArray(next.importWarnings) ? next.importWarnings : []).filter(message => typeof message === 'string');
  const { importWarnings: _warnings, ...accepted } = next;
  applyConfig(accepted);
}

function clearTabMemory() {
  clearHome();
  quarkLibraryPage = undefined;
  quarkLibraryHash = '#quark';
  tabMemory.clear();
  tvFocusHistory.clear();
  activeTab = lastContentFocus = undefined;
}

// Keep one list and its last detail per navigation entry, in this login only.
// Never keep a player, playback URL or pending transfer in a tab snapshot.
function rememberTab() {
  if (!activeTab || !content.children.length || content.firstElementChild.matches('.loading')) return;
  const entry = activeTab.detail || activeTab.list;
  const focus = content.contains(lastContentFocus) ? lastContentFocus : null;
  entry.scroll = [window.scrollX, window.scrollY];
  entry.key = focus && tvFocusKey(focus);
  entry.offset = focus?.getBoundingClientRect().top;
  if (activeTab.detail) {
    entry.episode = detail?.selectedEpisode;
    entry.expanded = [...content.querySelectorAll('.detail-summary details')].map(item => item.open);
  } else {
    entry.input = $('input[type="search"]', content)?.value;
    const cache = activeTab.name === 'home' ? homePage : activeTab.name === 'quark' ? quarkLibraryPage : null;
    if (cache?.page.isConnected) cache.focus = focus;
  }
}

function restoreTab(entry, element) {
  if (!entry?.scroll) return;
  const input = $('input[type="search"]', content);
  if (input && entry.input !== undefined) input.value = entry.input;
  content.querySelectorAll('.detail-summary details').forEach((item, index) => { item.open = Boolean(entry.expanded?.[index]); });
  const focus = element?.isConnected ? element : entry.key && tvControls(content).find(item => tvFocusKey(item) === entry.key);
  if (focus) {
    focus.focus({ preventScroll: true });
    if (tvMode) revealTvShelfCard(focus.closest('.media-card'));
    tvRoutePending = false;
  }
  window.scrollTo(...entry.scroll);
  if (focus && Number.isFinite(entry.offset)) window.scrollBy(0, focus.getBoundingClientRect().top - entry.offset);
}

function returnToList() {
  location.hash = activeTab?.list.hash ?? (location.hash.startsWith('#quark-detail') ? quarkLibraryHash : '#home');
}

function openTabDetail(view, params) {
  const hash = `#${view}?${new URLSearchParams(params)}`;
  history.pushState({ tab: activeTab?.name, list: activeTab?.list.hash }, '', hash);
  void renderRoute(true);
}

function openItem(item, resume = false, opener = document.activeElement) {
  if (!visibleItem(item)) { leaveAdultScreen(); return; }
  if (opener && content.contains(opener)) lastContentFocus = opener;
  if (item.source === 'quark-library') {
    openTabDetail('quark-detail', { id: item.id });
  }
  else if (item.key?.startsWith('link:')) goto('link', { url: item.url || item.key.slice(5), resume: resume ? '1' : '0' });
  else {
    const candidates = item.items ? sourceCandidates(item, item.items) : [item];
    const selected = candidates.find(candidate => candidate.source === item.source && String(candidate.id) === String(item.id)) || candidates[0];
    if (!selected) return notify('这个分类暂时没有可用的影视源，请重新搜索。', true);
    const home = opener?.closest('#browse-results') && item.items;
    const saved = library.history.find(record => sameContentCategory(item, record) &&
      (home ? candidates.some(candidate => sameSourceItem(candidate, record)) : record.key === item.key) &&
      config.sources.some(source => source.id === record.source && source.enabled !== false));
    openingItem = { ...item, ...selected, ...(saved || {}) };
    if (home) {
      // Keep every original source key. The display key never replaces
      // the provider's id when fetching details or verifying a stream.
      const current = candidates.find(row => sameSourceItem(row, openingItem));
      openingItem.homeGroup = { key: saved?.key || item.key, items: candidates, doubanId: item.douban?.id };
      openingItem.key = current.key || item.key;
      openingItem.candidates = candidates;
    }
    openTabDetail('detail', { source: openingItem.source, id: openingItem.id });
  }
}

const tvScriptSupport = new Map();
function tvHasGlyphs(sample) {
  if (tvScriptSupport.has(sample)) return tvScriptSupport.get(sample);
  let supported = false;
  try {
    // Missing glyphs in older TV WebViews paint the same blank or square.
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 48;
    const context = canvas.getContext('2d');
    context.font = '24px ' + getComputedStyle(document.body).fontFamily;
    const pixels = letter => {
      context.clearRect(0, 0, 48, 48);
      context.fillText(letter, 2, 32);
      return context.getImageData(0, 0, 48, 48).data;
    };
    const a = pixels(sample[0]), b = pixels(sample[1]);
    supported = a.some((value, index) => value !== b[index]);
  } catch { /* Canvas readback can be unavailable on older TVs. */ }
  tvScriptSupport.set(sample, supported);
  return supported;
}

function displayTitle(item) {
  if (!tvMode || item.source !== 'quark-library') return item.title;
  const readable = title => (!/[\u0b80-\u0bff]/.test(title) || tvHasGlyphs('அக'))
    && (!/[\u0c00-\u0c7f]/.test(title) || tvHasGlyphs('అక'));
  if (readable(item.title)) return item.title;
  const names = [...(Array.isArray(item.aliases) ? item.aliases : []), item.originalTitle]
    .filter(name => typeof name === 'string' && name.trim() && readable(name));
  return names.find(name => /[\u3400-\u9fff]/.test(name)) || names[0] || `影片 ${item.id}`;
}

function card(item, options = {}) {
  const element = node('article', undefined, 'media-card');
  const title = displayTitle(item);
  element.dataset.focusScope = `film:${item.homeKey || item.key || JSON.stringify([item.source, item.id, item.title, item.year])}`;
  const cover = button('', event => openItem(item, options.resume, event.currentTarget), 'poster-link');
  cover.setAttribute('aria-label', `${options.resume ? '继续观看' : item.source === 'quark-library' ? '查看' : '播放'} ${title}`);
  const poster = posterFor(item);
  const placeholder = node('span', title, 'poster-fallback');
  if (poster) {
    const image = posterImage(item, poster, options.priority);
    image.addEventListener('load', () => { placeholder.hidden = true; }, { once: true });
    cover.append(image);
  }
  cover.append(placeholder);
  if (item.source === 'quark-library' && item.netflix === true) cover.append(node('span', '奈飞', 'netflix-badge'));
  const hasDoubanRating = Number.isFinite(item.douban?.score);
  const rating = hasDoubanRating ? item.douban : item.tmdb || item.douban;
  if (rating?.id && Number.isFinite(rating.score) && rating.score >= 0 && rating.score <= 10) {
    const badge = node('span', `${hasDoubanRating ? '豆瓣' : 'TMDB'} ${rating.score.toFixed(1)}`, 'rating-badge');
    badge.title = hasDoubanRating ? '豆瓣评分由影视源提供，可能存在更新延迟。' : 'TMDB 评分'; cover.append(badge);
  }
  cover.append(node('span', options.resume ? `继续 · ${formatTime(item.position || 0)}` : item.remarks || `${item.year || '年份未知'} · ${item.typeName || typeLabel(item.type)}`, 'poster-tag'));
  if (item.duration > 0 && options.resume) {
    const progress = node('progress'); progress.max = item.duration; progress.value = item.position || 0;
    progress.setAttribute('aria-label', '观看进度'); cover.append(progress);
  }
  const metadata = node('p', options.resume ? sourceName(item.source) : item.source === 'quark-library' ? `${item.year || '年份未知'} · ${(item.genres || []).slice(0, 2).join(' · ') || item.typeName || typeLabel(item.type)}` : `${item.year || '年份未知'} · ${item.typeName || typeLabel(item.type)} · ${item.items?.length || 1} 个来源`, 'card-meta'); metadata.title = (item.genres || []).join(' · ');
  element.append(cover, node('h3', title, 'card-title'), metadata);
  if (item.seasonChoices?.length > 1) {
    const seasons = node('details', undefined, 'card-seasons');
    seasons.dataset.seriesKey = item.seriesKey;
    seasons.open = options.openSeasons?.has(item.seriesKey) || false;
    const summary = node('summary', `选季（${item.seasonChoices.length}）`); summary.tabIndex = 0;
    summary.setAttribute('aria-label', `${item.seriesTitle || item.title} · 选季`);
    seasons.append(summary);
    for (const season of item.seasonChoices) {
      const title = [season.seasonLabel, season.year].filter(Boolean).join(' · ');
      const choice = button(title, event => openItem(season, false, event.currentTarget), 'button subtle small');
      seasons.append(choice);
    }
    element.append(seasons);
  }
  if (options.releaseDates) element.append(node('p', browseReleaseDate(item) || '上映日期未知', 'card-date'));
  if (options.remove) {
    const remove = button('×', options.remove, 'card-delete'); remove.setAttribute('aria-label', `移除 ${title}`); element.append(remove);
  }
  return element;
}

function grid(items, options = {}) {
  const element = node('div', undefined, 'poster-grid');
  items.filter(visibleItem).forEach((item, index) => element.append(card(item, typeof options === 'function' ? options(item) : { ...options, priority: index < (options.priorityCount || 0) })));
  return element;
}

function urlForm() {
  const panel = node('section', undefined, 'url-panel');
  panel.append(node('h2', '已有视频链接？直接开始看'), node('p', '粘贴视频页、MP4 或 M3U8 链接，选择解析线路播放。', 'muted'));
  const form = node('form', undefined, 'url-form');
  const input = node('input'); input.type = 'url'; input.required = true; input.placeholder = 'https://…'; input.setAttribute('aria-label', '视频链接');
  const submit = node('button', '播放链接 →', 'button primary'); submit.type = 'submit';
  form.append(input, submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const url = httpUrl(input.value.trim());
    if (!url) return notify('请输入有效的 HTTP 或 HTTPS 视频链接', true);
    goto('link', { url });
  });
  panel.append(form);
  return panel;
}

async function addPresets(element) {
  element.disabled = true;
  try {
    const presets = await api('/api/config/presets');
    acceptImport(await api('/api/config/import', { method: 'POST', body: { config: presets } }));
    updateSourceStatus(); await renderRoute(); notify('内置影视源已添加，原有自定义源已保留');
  } catch (error) { notify(`添加失败：${error.message}`, true); }
  finally { element.disabled = false; }
}

function presetButton() {
  return button('添加内置影视源', event => void addPresets(event.currentTarget), 'button small primary');
}

function groupCards(groups) {
  return groups.map(group => {
    const items = sourceCandidates(group, group.items || []);
    const fields = group.homeKey ? { ...items[0], ...group } : { ...group, ...items[0] };
    return items.length ? { ...fields, key: group.key, items, releaseDate: browseReleaseDate(group), genres: group.genres || items[0].genres || [] } : null;
  }).filter(Boolean);
}

function mergeGroups(previous, incoming) {
  const groups = new Map(previous.map(group => [group.key, { ...group, items: [...group.items] }]));
  for (const group of incoming) {
    const existing = groups.get(group.key);
    const genres = [...group.items.flatMap(item => item.genres || []), ...(group.genres || [])];
    if (!existing) groups.set(group.key, { ...group, items: [...group.items], releaseDate: browseReleaseDate(group), genres: [...new Set(genres)] });
    else {
      existing.releaseDate = [browseReleaseDate(existing), browseReleaseDate(group)].filter(Boolean).sort()[0] || '';
      existing.genres = [...new Set([...(existing.genres || []), ...genres])];
      for (const item of group.items) if (!existing.items.some(other => other.source === item.source && String(other.id) === String(item.id))) existing.items.push(item);
    }
  }
  return [...groups.values()];
}

// Source pages can overlap. Keep ownership and only the extra versions
// found later, not a second copy of every poster in the browsing session.
function homePosition() {
  const identities = new Map(), titles = new Map(), byId = new Map();
  function identify(group, batch) {
    const key = group.homeKey || group.key;
    const id = group.douban?.id;
    const year = Number(/^\d{4}/.exec(group.year)?.[0]);
    const fits = entry => !year || !entry.minYear || (year >= entry.maxYear - 1 && year <= entry.minYear + 1);
    let owner = identities.get(key);
    if (!owner && group.homeIdKey && year) {
      owner = byId.get(group.homeIdKey)?.find(fits);
    }
    if (!owner) {
      for (const title of group.homeTitleKeys || []) {
        const match = titles.get(title);
        if (match && fits(match) && (!match.id || !id || match.id === id)) { owner = match; break; }
      }
    }
    owner ||= { batch, id };
    if (year) {
      owner.minYear = Math.min(owner.minYear || year, year);
      owner.maxYear = Math.max(owner.maxYear || year, year);
    }
    owner.id ||= id;
    identities.set(key, owner);
    if (group.homeIdKey && year) {
      const known = byId.get(group.homeIdKey) || [];
      if (!known.includes(owner)) known.push(owner);
      byId.set(group.homeIdKey, known);
    }
    for (const title of group.homeTitleKeys || []) {
      if (!titles.has(title)) titles.set(title, owner);
      else if (titles.get(title) !== owner) titles.set(title, null);
    }
    return owner;
  }
  return { number: 1, starts: [{ batch: 1, part: 0 }], next: new Map(), identify };
}

function mergeHomeGroup(first, incoming) {
  const group = first || { ...incoming, items: [], genres: [], countries: [] };
  const date = browseReleaseDate(incoming);
  if (date && (!group.releaseDate || date < group.releaseDate)) group.releaseDate = date;
  for (const field of ['poster', 'typeName', 'remarks', 'netflix']) if (!group[field] && incoming[field]) group[field] = incoming[field];
  if (incoming.douban) group.douban = { ...incoming.douban, ...group.douban };
  group.genres = [...new Set([...group.genres, ...incoming.items.flatMap(item => item.genres || []), ...(incoming.genres || [])])];
  group.countries = [...new Set([...group.countries, ...(incoming.countries || [])])];
  for (const item of incoming.items) {
    if (!group.items.some(other => sameSourceItem(other, item))) group.items.push(item);
  }
  return group;
}

function partitionHomeRows(position, batch, rows) {
  const local = new Map();
  for (const row of rows) {
    const owner = position.identify(row, batch);
    if (owner.batch !== batch) {
      owner.extra = mergeHomeGroup(owner.extra, row);
      continue;
    }
    local.set(owner, mergeHomeGroup(local.get(owner), row));
  }
  for (const [owner, group] of local) {
    if (owner.extra) mergeHomeGroup(group, owner.extra);
  }
  return [...local.values()];
}

function failuresList(sources, label = '影视源', hasResults = true) {
  if (!sources?.length) return null;
  const failures = node('details', undefined, 'failure-list');
  failures.append(node('summary', `${sources.length} 个${label}未返回内容，${hasResults ? '其他来源不受影响' : '展开查看原因'}`));
  for (const source of sources) failures.append(node('p', `${source.name || source.source}：${source.error}`));
  return failures;
}

function unavailableSources(result, retry) {
  if (result.complete === false) return node('p', '影视源此前均未通过检测，正在重新检测…', 'resource-progress muted');
  const panel = empty('所有影视源暂不可用', '后台正在等待重试。可在「资源设置 → 影视源维护」选择「立即检测影视源」，或稍后重新加载。', retry);
  panel.append(' ', button('前往资源设置', () => { openSettingsSections.add('影视源维护'); goto('settings'); }, 'button subtle'));
  return panel;
}

function emptyCatalogPage(filters, hasMore, hasErrors, retry) {
  if (hasMore) return empty('本页暂无匹配影片', '可加载下一页继续查找。');
  if (hasErrors) return empty('暂未找到可确认的影片', '部分片目信息尚未取得，可以稍后重试。', retry);
  const filtered = filters.genre || filters.year || filters.country || filters.platform;
  return filtered ? empty('没有符合条件的影片', Object.hasOwn(filters, 'platform') ? '可调整年份、国家或平台。' : '可调整类型、年份或制片国家。')
    : empty('这个分类暂时没有影片', '试试其他分类或稍后重新加载。', retry);
}

const browseGenres = ['喜剧', '惊悚', '恐怖', '动作', '爱情', '科幻', '悬疑', '犯罪', '战争', '剧情', '动画', '冒险', '奇幻', '家庭', '历史', '纪录', '武侠', '古装', '音乐', '运动', '青春'];

function browseParams(category, source = '', filters = {}) {
  return { category, ...(source ? { source } : {}), ...(filters.genre ? { genre: filters.genre } : {}), ...(filters.year ? { year: filters.year } : {}), ...(filters.country ? { country: filters.country } : {}), ...(filters.platform ? { platform: filters.platform } : {}), ...(filters.sort && filters.sort !== 'updated' ? { sort: filters.sort } : {}) };
}

function mountFilters(page, controls, row, filters, source) {
  if (!tvMode) { page.append(row); return; }
  page.classList.add('tv-catalog');
  const panel = node('div', undefined, 'tv-filter-panel');
  panel.id = 'tv-filters';
  if (source) {
    const label = node('label', undefined, 'browse-filter');
    label.append(node('span', '影视源'), source); row.append(label);
  }
  const count = Object.values(filters).filter(value => value && value !== 'updated').length;
  function display(open) {
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? '收起筛选' : count ? '筛选 · ' + count : '筛选';
  }
  const toggle = button('筛选', () => {
    display(panel.hidden);
    tvAim(panel.hidden ? toggle : tvControls(panel)[0]);
  }, 'button tv-filter-toggle');
  toggle.setAttribute('aria-controls', panel.id);
  const done = button('查看影片', () => {
    display(false); tvAim($('.poster-link', page) || toggle);
  }, 'button tv-filter-done');
  panel.append(row, done);
  controls.append(toggle); page.append(panel);
  const saved = tvFocusHistory.get(location.hash);
  display(Boolean(saved?.editingFilters));
}

function quarkFilterTags(filters, onChange, home = false) {
  const prefix = home ? '' : '夸克';
  const row = node('div', undefined, 'quark-filter-tags');
  const pages = new Map();
  function group(key, label, aria) {
    const field = node('div', undefined, 'quark-filter-group');
    field.dataset.focusScope = `quark-filter-${key}`;
    field.setAttribute('role', 'group');
    field.setAttribute('aria-label', aria);
    const options = node('div', undefined, 'quark-filter-options');
    field.append(node('span', label, 'quark-filter-label'), options);
    row.append(field);
    return (entries, extra) => {
      const existing = new Map([...options.children].map(tag => [tag.dataset.value, tag]));
      const tags = entries.map(([value, title]) => {
        const tag = existing.get(value) || button(title, () => {
          if (filters[key] !== value) onChange({ ...filters, [key]: value });
          else if (key === 'sort') onChange({ ...filters, sort: '' });
        }, 'quark-filter-tag');
        tag.dataset.value = value;
        tag.setAttribute('aria-pressed', String(filters[key] === value));
        return tag;
      });
      if (extra) tags.push(extra);
      if (tags.length === options.children.length && tags.every((tag, i) => tag === options.children[i])) return;
      const active = document.activeElement;
      options.replaceChildren(...tags);
      if (tags.includes(active)) active.focus({ preventScroll: true });
    };
  }
  const sort = group('sort', '排列', prefix + '影片排序');
  const genre = group('genre', '类型', prefix + '影片类型');
  const year = group('year', '上映年份', prefix + '上映年份');
  const country = group('country', '制片国家/地区', prefix + '制片国家/地区');
  const orders = [['release-score', '最热'], ['release', '最新'], ['score', '高分好评']];
  if (home) {
    orders.push(['year', '年份'], ['updated', '默认顺序']);
    group('platform', '平台', '影片平台')([['', '全部平台'], ['netflix', '奈飞（Netflix）']]);
  }
  sort(orders);
  let years = [], showAllYears = false;
  const moreYears = button('更多年份', () => { showAllYears = !showAllYears; drawYears(); }, 'quark-filter-tag quark-more-years');
  function choices(values, all) { return [['', all], ...values.map(value => [value, value])]; }
  function drawYears() {
    const visible = showAllYears ? years : years.filter((value, i) => i < 8 || value === filters.year);
    moreYears.textContent = showAllYears ? '收起年份' : '更多年份';
    moreYears.setAttribute('aria-expanded', String(showAllYears));
    year(choices(visible, '全部年份'), years.length > visible.length || showAllYears ? moreYears : undefined);
  }
  function update(facets = {}, page = 1) {
    pages.set(page, facets);
    const values = key => [...new Set([...pages.values()].flatMap(set => set[key] || []).map(String).filter(Boolean))];
    const genres = values('genres'), countries = values('countries');
    if (home) {
      if (!genres.length) genres.push(...browseGenres);
      if (filters.genre && !genres.includes(filters.genre)) genres.push(filters.genre);
      countries.splice(0, countries.length, '中国', '美国', '日本', '韩国', '泰国', '印度', '英国', '法国', '德国', '加拿大', '西班牙', '意大利', '澳大利亚', '其他');
      if (filters.country && !countries.includes(filters.country)) countries.push(filters.country);
    }
    genre(choices(genres, '全部类型'));
    country(choices(countries, '全部国家/地区'));
    const currentYear = new Date().getFullYear();
    const available = home ? Array.from({ length: currentYear - 1899 }, (_, i) => String(currentYear - i)) : [];
    years = [...new Set([...available, ...values('years'), filters.year].filter(Boolean))].sort((a, b) => Number(b) - Number(a));
    drawYears();
  }
  update();
  return { row, update };
}

function browseReleaseDate(item) {
  return [item.releaseDate, ...(item.items || []).map(value => value.releaseDate)].filter(value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value); return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }).sort()[0] || '';
}

function sortBrowseGroups(groups, sort) {
  // Popularity and scores are ranked by the provider across the source batch.
  if (!['year', 'release'].includes(sort)) return groups;
  const value = group => {
    if (sort === 'year') return /^\d{4}$/.test(group.year) ? Number(group.year) : 0;
    const date = browseReleaseDate(group);
    return date ? Number(date.replaceAll('-', '')) : 0;
  };
  return [...groups].sort((first, second) => value(second) - value(first));
}

function categoryTabs(category, selectedSource = '', filters = {}) {
  const tabs = node('div', undefined, 'category-tabs'); tabs.setAttribute('aria-label', '影视分类');
  const categories = { ...quarkCategories, ...(config.showAdult === true ? { adult: '三级' } : {}) };
  for (const [id, name] of Object.entries(categories)) {
    const tab = button(name, () => {
      goto('home', browseParams(id, selectedSource, filters));
    }, `button${id === category ? ' selected' : ''}`);
    tab.setAttribute('aria-pressed', String(id === category)); tabs.append(tab);
  }
  return tabs;
}

function homePager(parent, name, move, top = false) {
  const pager = node('div', undefined, 'home-pagination quark-pagination' + (top ? ' quark-pagination-top' : ''));
  pager.dataset.focusScope = name;
  pager.setAttribute('role', 'navigation');
  pager.setAttribute('aria-label', name);
  const previous = button('上一页', () => move(-1), 'button subtle');
  const label = node('span', '', 'quark-page-number');
  const next = button('下一页', () => move(1), 'button subtle');
  pager.append(previous, label, next);
  pager.hidden = true;
  parent.append(pager);
  return (number, more, busy = false) => {
    pager.hidden = number === 1 && !more;
    label.textContent = busy ? '加载中…' : `第 ${number} 页`;
    previous.disabled = busy || number === 1;
    next.disabled = busy || !more;
  };
}

function homeCollection(key, title, records, action, placeholder) {
  const panel = section(title, records.length ? `${records.length} 部影片` : '', action);
  panel.dataset.collection = key;
  if (!records.length) { panel.append(placeholder); return panel; }
  if (tvMode) {
    panel.classList.add('tv-shelf');
    const row = grid(records.slice(0, 12), { resume: key === 'recent' });
    // The same film can occur in history, favourites and the catalogue.
    for (const card of row.children) card.dataset.focusScope = key + ':' + card.dataset.focusScope;
    panel.append(row);
    return panel;
  }
  const size = 6, pages = Math.ceil(records.length / size);
  const list = node('div'); panel.append(list);
  const pager = homePager(panel, title + '分页', delta => draw(collectionPages[key] + delta, true));
  function draw(number, moving) {
    number = collectionPages[key] = Math.max(1, Math.min(number, pages));
    list.replaceChildren(grid(records.slice((number - 1) * size, number * size), { resume: key === 'recent' }));
    pager(number, number < pages);
    if (moving) tvAim($('.poster-link', list));
  }
  draw(collectionPages[key]);
  return panel;
}

async function renderHome(category = 'movie', selectedSource = '', stamp = routeVersion, statePromise = null, filters = {}) {
  if (selectedSource && !config.sources.some(source => source.id === selectedSource && source.enabled !== false)) selectedSource = '';
  filters = { genre: filters.genre || '', year: filters.year || '', country: filters.country || '', platform: filters.platform === 'netflix' ? 'netflix' : '', sort: ['release', 'year', 'score', 'release-score', 'latest-hot'].includes(filters.sort) ? filters.sort : 'updated' };
  const page = node('div', undefined, 'home-page');
  const catalog = section('发现好故事', '片单在后台自动更新');
  const controls = node('div', undefined, 'browse-controls quark-browse-controls');
  const categories = { ...quarkCategories, ...(config.showAdult === true ? { adult: '三级' } : {}) };
  if (!Object.hasOwn(categories, category)) category = 'movie';
  const params = browseParams(category, selectedSource, filters);
  const key = new URLSearchParams(params).toString();
  const position = homePositions.get(key) || homePosition();
  homePositions.delete(key); homePositions.set(key, position);
  if (homePositions.size > 24) homePositions.delete(homePositions.keys().next().value);
  function filter(source, values) {
    const next = browseParams(category, source, values);
    homePositions.delete(new URLSearchParams(next).toString());
    goto('home', next);
  }
  const tabs = categoryTabs(category, selectedSource, filters);
  const select = node('select'); select.setAttribute('aria-label', '浏览影视源');
  const all = node('option', '全部影视源'); all.value = ''; select.append(all);
  function updateSourceChoices() {
    select.replaceChildren(all);
    for (const source of config.sources.filter(source => source.enabled !== false && (source.id === selectedSource || Date.now() - (sourceSuccess.get(source.id) || 0) < 5 * 60 * 1000))) {
      const option = node('option', source.name); option.value = source.id; select.append(option);
    }
    select.value = [...select.options].some(option => option.value === selectedSource) ? selectedSource : '';
  }
  updateSourceChoices();
  select.addEventListener('change', () => filter(select.value, filters));
  controls.append(tabs, select); catalog.append(controls);
  const filterBar = quarkFilterTags(filters, next => filter(selectedSource, next), true);
  mountFilters(catalog, controls, filterBar.row, { ...filters, source: selectedSource }, select);
  const notes = { year: '本批影片按上映年份从新到旧排列。', release: '本批影片按上映日期从新到旧排列，日期未知的排在末尾。', score: '本批影片按评分从高到低排列。', 'release-score': '本批影片按热度排列。', 'latest-hot': '按上映年份从新到旧，同年按热度排序。' };
  const sortNote = node('p', notes[filters.sort] || '', 'filter-note muted'); sortNote.hidden = !notes[filters.sort]; catalog.append(sortNote);
  const listing = node('div'); listing.id = 'browse-results'; catalog.append(listing);
  const pagers = [homePager(controls, '首页顶部分页', move, true), homePager(catalog, '首页分页', move)];
  page.append(catalog);
  if (!config.sources.some(source => source.enabled !== false)) {
    const guide = node('div', '还没有影视源。添加内置源，或导入兼容 MoonTV / KatelyaTV 的配置后即可浏览影片。', 'notice');
    guide.append(presetButton(), button('导入自定义源', () => goto('settings'), 'button small')); listing.append(guide);
  }
  const shelves = tvMode && category === 'movie' && Object.keys(params).length === 1;
  const collections = node('div', undefined, shelves ? 'home-collections tv-shelves' : 'home-collections');
  const drawCollections = () => {
    if (tvMode && !shelves) return;
    const recent = library.history.filter(item => !item.key.startsWith('link:') && visibleItem(item));
    const historyLink = externalLink('全部记录 →', `${location.origin}/#history`, 'text-link');
    historyLink.target = '_self'; historyLink.removeAttribute('rel');
    const savedFavorites = library.favorites.filter(visibleItem);
    const rows = [];
    if (recent.length || !shelves) rows.push(homeCollection('recent', '继续观看', recent, historyLink, empty('从一部影片开始', '搜索并播放后，观看进度会保存在这里。', button('搜索影片', () => goto('search'), 'button primary'))));
    if (savedFavorites.length || !shelves) rows.push(homeCollection('favorites', '我的收藏', savedFavorites, button('查看全部 →', () => goto('favorites'), 'button subtle small'), node('p', '遇到喜欢的影片，点亮收藏按钮，留给下次观看。', 'muted')));
    const anchor = shelves && listing.contains(document.activeElement) && document.activeElement;
    const top = anchor && anchor.getBoundingClientRect().top;
    if (shelves && rows.length) rows.push(node('h2', categories[category], 'tv-grid-title'));
    collections.hidden = !rows.length;
    collections.replaceChildren(...rows);
    if (anchor) window.scrollBy(0, anchor.getBoundingClientRect().top - top);
  };
  drawCollections();
  if (shelves) catalog.insertBefore(collections, listing);
  else if (!tvMode) page.append(collections);
  const platforms = section('平台入口', '在平台找到视频页后，粘贴链接解析');
  const platformGrid = node('div', undefined, 'platform-grid');
  for (const platform of config.platforms.filter(item => item.enabled !== false && httpUrl(item.url))) {
    const link = externalLink('', platform.url, 'platform-link');
    const caption = node('div'); caption.append(node('strong', platform.name), node('small', platform.category || '视频平台'));
    link.append(node('span', platform.name.slice(0, 1), 'platform-logo'), caption, node('span', '↗', 'platform-arrow')); platformGrid.append(link);
  }
  platforms.append(platformGrid.childElementCount ? platformGrid : empty('暂无平台入口', '可在资源设置中添加平台链接。')); page.append(urlForm(), platforms);
  content.replaceChildren(page);
  const sourcesAtEntry = resourceVersion, hash = location.hash;
  const valid = () => stamp === routeVersion && hash === location.hash && sourcesAtEntry === resourceVersion && page.isConnected;
  let generation = 0, pending, more = false, batch, groups = [], lastResult;
  const size = 100;
  const syncLibrary = promise => void promise?.then(state => {
    if (!state || !valid()) return;
    library = state;
    // Keep a collection stable while its original card is selected. Playback
    // can move that title to the beginning of the history on another page.
    if (!collections.contains(document.activeElement)) drawCollections();
  });
  syncLibrary(statePromise);
  homePage = {
    page, hash, resourceVersion,
    restore(nextStamp, promise) {
      stamp = nextStamp;
      content.replaceChildren(page);
      syncLibrary(promise);
      // Reattach and focus the original card before a cold snapshot can
      // redraw it. Subsequent polls preserve its viewport offset by key.
      if (pending) {
        generation++;
        pending = undefined;
        updatePagers();
        if (!lastResult || lastResult.complete === false) {
          void Promise.resolve().then(() => { if (valid()) return loadPage(position.number); });
        }
      }
    }
  };
  function updatePagers() {
    for (const display of pagers) display(position.number, more, Boolean(pending));
  }
  function move(delta) {
    if (pending || (delta > 0 && !more) || (delta < 0 && position.number <= 1)) return;
    void loadPage(position.number + delta);
  }
  function show(number, result, moving) {
    const start = position.starts[number - 1];
    const maxPart = Math.max(0, Math.ceil(groups.length / size) - 1);
    if (result.complete !== false) start.part = Math.min(start.part, maxPart);
    const offset = start.part * size;
    const visible = groups.slice(offset, offset + size);
    position.number = number;
    const leftovers = groups.length > offset + size;
    const next = position.next.get(start.batch) ?? (result.hasMore && start.batch < 100 ? start.batch + 1 : 0);
    more = leftovers || Boolean(next);
    if (more) position.starts[number] = leftovers ? { batch: start.batch, part: start.part + 1 } : { batch: next, part: 0 };
    const active = document.activeElement;
    const anchor = listing.contains(active) && active.closest('.media-card');
    const before = anchor && anchor.getBoundingClientRect().top;
    const failures = failuresList(result.failedSources, '影视源', visible.length);
    const retry = button('重新加载', () => void loadPage(number, true));
    listing.replaceChildren();
    const deferFailures = tvMode && visible.length > 0;
    if (failures && !deferFailures) listing.append(failures);
    if (result.allSourcesQuarantined && !visible.length) {
      more = false;
      listing.append(unavailableSources(result, retry));
    } else {
      if (result.complete === false && !deferFailures) listing.append(node('p', pendingSources(result), 'resource-progress muted'));
      if (visible.length) listing.append(grid(groupCards(visible), { priorityCount: 6, releaseDates: filters.sort === 'release' }));
      else if (result.complete !== false) listing.append(emptyCatalogPage(filters, more, result.failedSources?.length, retry));
      if (deferFailures && failures) listing.append(failures);
      if (deferFailures && result.complete === false) listing.append(node('p', pendingSources(result), 'resource-progress muted'));
      if (result.complete !== false && result.deferredSources?.length) {
        listing.append(node('p', `本轮还有 ${result.deferredSources.length} 个影视源待检查。`, 'muted'),
          button('继续检查剩余影视源', () => void loadPage(number, true, true), 'button subtle'));
      }
    }
    updatePagers();
    if (moving) {
      const first = $('.poster-link', listing);
      if (first) first.focus({ preventScroll: true });
      listing.scrollIntoView({ block: 'start' });
    } else if (anchor) {
      const replacement = [...listing.querySelectorAll('.media-card')].find(card => card.dataset.focusScope === anchor.dataset.focusScope);
      if (replacement) {
        $('.poster-link', replacement).focus({ preventScroll: true });
        window.scrollBy(0, replacement.getBoundingClientRect().top - before);
      }
    }
  }
  async function loadPage(number, force = false, resume = false) {
    const start = position.starts[number - 1];
    let moving = number !== position.number;
    if (batch === start.batch && lastResult?.complete !== false && lastResult && !force) {
      show(number, lastResult, moving);
      return;
    }
    pending = ++generation;
    const ticket = pending;
    const current = () => valid() && ticket === generation;
    updatePagers();
    if (!lastResult) listing.replaceChildren(node('div', `正在加载${categories[category]}…`, 'loading'));
    try {
      for (let skipped = 0; skipped < 3; skipped++) {
        const path = `/api/browse?${new URLSearchParams({ ...params, page: start.batch, progressive: '1', snapshot: '1' })}`;
        let duplicate = false;
        const draw = result => {
          updateSourceChoices();
          filterBar.update(result.facets, start.batch);
          const allowed = row => (category === 'adult') === (row.category === 'adult');
          const rows = [...(result.groups || []), ...(result.cachedMatches || [])].filter(allowed)
            .map(group => ({ ...group, items: group.items.filter(allowed) })).filter(group => group.items.length);
          // New snapshots already contain the complete set of sources so far.
          // Older progressive responses may only carry incremental metadata.
          const previous = batch === start.batch && (lastResult?.complete === false || resume) &&
            !rows.some(row => row.homeKey) ? groups : [];
          const incoming = partitionHomeRows(position, start.batch, [...previous, ...rows]);
          if (moving && !incoming.length && (rows.length || result.complete === false)) {
            duplicate = true;
            return;
          }
          duplicate = false;
          groups = sortBrowseGroups(incoming, filters.sort);
          batch = start.batch; lastResult = result; browseGroups = groups;
          show(number, result, moving);
          moving = false;
        };
        const cached = !force && resourceSnapshot(path);
        if (cached?.complete === false) draw(cached);
        const result = await progressiveResults(path, current, draw, force, resume);
        if (!result || !current() || !duplicate) break;
        // A whole batch can be repeats. Keep the last useful page visible
        // and bound automatic reads even for sources that loop indefinitely.
        const next = result.hasMore && start.batch < 100 ? start.batch + 1 : 0;
        position.next.set(batch, next);
        for (const group of groups) {
          const extra = position.identify(group, batch).extra;
          if (extra) mergeHomeGroup(group, extra);
        }
        show(position.number, lastResult, false);
        if (!next || skipped === 2) {
          if (next) notify('本轮只有重复影片，已合并来源。可继续翻页。');
          break;
        }
        start.batch = next;
      }
    } catch (error) {
      if (!current()) return;
      if (error.adultHidden) { leaveAdultScreen(); return; }
      if (selectedSource) { sourceSuccess.delete(selectedSource); updateSourceChoices(); }
      if (!listing.querySelector('.poster-link')) listing.replaceChildren(empty('分类内容暂时不可用', error.message, button('重新加载', () => void loadPage(number, true, resume))));
      else notify(error.message, true);
    } finally {
      if (current()) { pending = undefined; updatePagers(); }
    }
  }
  if (config.sources.some(source => source.enabled !== false)) await loadPage(position.number);
}

function mergeQuarkCatalog(rows, incoming, sort, ordered = false) {
  const entries = new Map(), crossSource = new Map();
  const normalize = value => String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
  const compareOrder = (a, b) => (b.catalogOrder?.[0] ?? 0) - (a.catalogOrder?.[0] ?? 0)
    || String(b.catalogOrder?.[1] || '').localeCompare(String(a.catalogOrder?.[1] || ''));
  const byPopularity = sort === 'release-score';
  for (const item of [...rows, ...incoming]) {
    const same = entries.get(item.id);
    if (same) {
      const catalogOrder = byPopularity && compareOrder(same, item) < 0 ? same.catalogOrder : item.catalogOrder;
      entries.set(item.id, { ...same, ...item, netflix: same.netflix || item.netflix, catalogOrder });
      continue;
    }
    const identity = /^\d{4}$/.test(item.year) && item.type && normalize(item.title) ? JSON.stringify([normalize(item.title), item.year, item.type, item.category]) : '';
    const candidates = identity ? crossSource.get(identity) || [] : [];
    const previousId = candidates.find(id => {
      const prior = entries.get(id), a = normalize(prior.originalTitle), b = normalize(item.originalTitle);
      return id.startsWith('tmdb:') !== item.id.startsWith('tmdb:') && (!a || !b || a === b);
    });
    if (previousId) {
      const previous = entries.get(previousId);
      const addsScore = Number.isFinite(item.douban?.score) && !Number.isFinite(previous.douban?.score);
      const douban = addsScore ? item.douban : previous.douban;
      const betterOrder = byPopularity ? compareOrder(item, previous) < 0 : sort === 'score' && addsScore;
      entries.set(previousId, { ...previous, douban, netflix: previous.netflix || item.netflix, catalogOrder: betterOrder ? item.catalogOrder : previous.catalogOrder });
      continue;
    }
    entries.set(item.id, item);
    if (identity) crossSource.set(identity, [...candidates, item.id]);
  }
  const merged = [...entries.values()];
  return ordered ? merged : merged.sort(compareOrder);
}

function groupQuarkTitles(rows) {
  const cards = [], series = new Map(), seen = new Set();
  const normalize = value => String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
  for (const item of rows) {
    const title = normalize(item.title);
    const origin = item.seriesKey || normalize(item.originalTitle || item.title);
    const key = title && /^\d{4}$/.test(item.year) && item.type ? JSON.stringify([title, String(item.year), item.type, origin]) : '';
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    if (item.type !== 'series' || !item.seriesKey || !item.seasonLabel) { cards.push(key ? { ...item, browseKey: `title:${key}` } : item); continue; }
    const existing = series.get(item.seriesKey);
    if (existing) { existing.seasonChoices.push(item); continue; }
    const card = { ...item, browseKey: `series:${item.seriesKey}`, seasonChoices: [item] };
    series.set(item.seriesKey, card); cards.push(card);
  }
  return cards;
}

async function renderQuarkLibrary(params, stamp) {
  const hash = location.hash;
  quarkLibraryHash = hash;
  const query = (params.get('q') || '').trim().slice(0, 120);
  const categories = query ? { all: '全部片目', ...quarkCategories } : quarkCategories;
  const category = Object.hasOwn(categories, params.get('category')) ? params.get('category') : query ? 'all' : 'movie';
  const dedupeTitles = category === 'anime' || category === 'motion-comic';
  const filters = { genre: params.get('genre') || '', year: params.get('year') || '', country: params.get('country') || '', sort: ['release', 'score', 'release-score'].includes(params.get('sort')) ? params.get('sort') : '' };
  const sort = filters.sort || 'latest-hot';
  const searchArgs = query ? { q: query } : {};
  const clearSearch = () => goto('quark', { category: category === 'all' ? 'movie' : category });
  const form = node('form', undefined, 'search-form quark-search-form');
  form.setAttribute('role', 'search');
  form.setAttribute('aria-label', '搜索夸克片库');
  const search = node('input');
  search.type = 'search'; search.name = 'q'; search.maxLength = 120; search.value = query;
  search.placeholder = '片名、别名或片名＋年份'; search.setAttribute('aria-label', '夸克影院片名');
  const submit = node('button', '搜索', 'button primary'); submit.type = 'submit';
  form.append(search, submit);
  if (query) form.append(button('清除搜索', clearSearch, 'button subtle'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    const q = search.value.trim();
    if (q) goto('quark', q === query ? { category, ...filters, q } : { q });
    else if (query) clearSearch();
  });
  const page = section('夸克影院', '发现影片，自动准备当前影片或剧集，选择版本后播放', form);
  page.classList.add('quark-library-section');
  const tabs = node('div', undefined, 'category-tabs');
  for (const [id, title] of Object.entries(categories)) { const tab = button(title, () => goto('quark', { category: id, ...filters, genre: '', ...searchArgs }), `button${category === id ? ' selected' : ''}`); tab.setAttribute('aria-pressed', String(category === id)); tabs.append(tab); }
  const controls = node('div', undefined, 'browse-controls quark-browse-controls'); controls.append(tabs); page.append(controls);
  const filterBar = quarkFilterTags(filters, next => goto('quark', { category, ...next, ...searchArgs }));
  mountFilters(page, controls, filterBar.row, filters);
  const sortNote = node('p', undefined, 'filter-note muted'); page.append(sortNote);
  const scopeNotice = node('div', undefined, 'filter-note muted');
  scopeNotice.hidden = true;
  scopeNotice.setAttribute('role', 'status');
  page.append(scopeNotice);
  const listing = node('div'); listing.id = 'quark-library-results'; page.append(listing);
  const pagers = [controls, page].map(parent => {
    const top = parent === controls;
    const pager = node('div', undefined, top ? 'quark-pagination quark-pagination-top' : 'quark-pagination');
    pager.setAttribute('role', 'navigation');
    pager.setAttribute('aria-label', top ? '夸克影院顶部分页' : '夸克影院分页');
    const previous = button('上一页', () => void load(currentPage - 1), 'button subtle');
    const indicator = node('span', '第 1 页', 'quark-page-number');
    if (top) indicator.setAttribute('role', 'status');
    const next = button('下一页', () => void load(pages[currentPage] ? currentPage + 1 : currentPage), 'button subtle');
    pager.append(previous, indicator, next); parent.append(pager);
    return { previous, indicator, next };
  });
  const backToTop = button('回到顶部', () => {
    window.scrollTo(0, 0);
    $('[aria-pressed="true"]', tabs)?.focus({ preventScroll: true });
  }, 'button quark-back-to-top');
  backToTop.hidden = true;
  page.append(backToTop); content.replaceChildren(page);
  const maxPageSize = 100, pages = [], assigned = new Set(), assignedIds = new Set(), pageWarnings = new Map();
  let columns = gridColumns(), carry = new Map();
  let rows = [], items = new Map(), nextSourcePage = 1, currentPage = 0, sourceHasMore = true, loadError = '', loading = false;
  let netflixPage = 1, netflixRevision = '', catalogRevision = '', incomplete = false, revisionExpired = false;
  let watchingScope = false;
  const cardKey = item => item.browseKey || `id:${item.id}`;
  const wholeRows = count => count - count % columns;
  let pageSize = wholeRows(maxPageSize);
  function pending() {
    const remaining = new Map(carry);
    for (const [key, item] of items) remaining.set(key, item);
    const ids = new Set(assignedIds);
    return [...remaining].filter(([key, item]) => {
      if (assigned.has(key) || ids.has(item.id) || !visibleItem(item)) return false;
      ids.add(item.id);
      return true;
    });
  }
  const canAdvance = () => currentPage + 1 < pages.length || !revisionExpired && (sourceHasMore || pending().length > 0);
  const valid = () => stamp === routeVersion && hash === location.hash && content.contains(page);
  function updatePager(target = currentPage) {
    const atStart = loading || currentPage === 0;
    const atEnd = loading || !canAdvance();
    const label = loading ? `正在读取第 ${target + 1} 页…` : `第 ${currentPage + 1} 页`;
    for (const { previous, indicator, next } of pagers) {
      previous.disabled = atStart;
      next.disabled = atEnd;
      indicator.textContent = label;
    }
  }
  function updateBackToTop() {
    if (page.isConnected) backToTop.hidden = controls.getBoundingClientRect().bottom > 0;
  }
  function gridColumns() {
    const existing = $('.poster-grid', listing), layout = existing || grid([]);
    if (!existing) listing.append(layout);
    const tracks = getComputedStyle(layout).gridTemplateColumns.trim().split(/\s+/).length;
    if (!existing) layout.remove();
    return tracks;
  }
  function assign(entries, index) {
    pages[index] = entries.map(([, item]) => item);
    for (const [key, item] of entries) { assigned.add(key); assignedIds.add(item.id); carry.delete(key); }
  }
  function resize(focus = document.activeElement, restoring = false) {
    if (!valid() || loading) return;
    const tracks = gridColumns();
    if (tracks === columns) return;
    columns = tracks;
    pageSize = wholeRows(maxPageSize);
    if (!pages.length) return;
    const focused = listing.contains(focus);
    const oldCards = [...listing.querySelectorAll('.media-card')];
    const anchor = focused ? focus.closest('.media-card') : oldCards.find(card => card.getBoundingClientRect().bottom > 0);
    const key = anchor?.dataset.quarkCardKey, offset = anchor?.getBoundingClientRect().top;
    const saved = pages.flat().map(item => [cardKey(item), item]);
    const pool = revisionExpired ? saved : [...saved, ...pending()];
    const count = Math.min(pool.length, Math.ceil(saved.length / pageSize) * pageSize);
    const shown = sourceHasMore && !revisionExpired ? wholeRows(count) : count;
    const preserved = saved.length + carry.size;
    pages.length = 0;
    assigned.clear();
    assignedIds.clear();
    carry = new Map(pool.slice(shown, preserved));
    for (let i = 0; i < shown; i += pageSize) assign(pool.slice(i, Math.min(i + pageSize, shown)), pages.length);
    const focusPage = restoring && key ? pages.findIndex(entries => entries.some(item => cardKey(item) === key)) : -1;
    display(focusPage >= 0 ? focusPage : Math.max(0, Math.min(currentPage, pages.length - 1)), false);
    const replacement = key && [...listing.querySelectorAll('.media-card')].find(card => card.dataset.quarkCardKey === key);
    if (focused) {
      const control = replacement && [...replacement.querySelectorAll('button,summary')].find(element => tvFocusKey(element) === tvFocusKey(focus))
        || $('.poster-link', replacement || listing);
      if (control && restoring) quarkLibraryPage.focus = control;
      control?.focus({ preventScroll: true });
    }
    if (replacement && !restoring) window.scrollBy(0, replacement.getBoundingClientRect().top - offset);
  }
  quarkLibraryPage = {
    hash, page, resourceVersion, updateBackToTop, resize,
    loaded: () => pages.length > 0,
    restore(nextStamp) {
      stamp = nextStamp;
      loading = false;
      content.replaceChildren(page);
      resize(this.focus, true);
      updatePager();
      updateBackToTop();
    }
  };
  updateBackToTop();
  function display(index, scroll = true) {
    const changed = index !== currentPage;
    currentPage = index;
    const displayed = (pages[index] || []).map(saved => {
      const item = items.get(cardKey(saved));
      if (item?.id === saved.id) return item;
      return item?.seasonChoices ? { ...saved, seasonChoices: item.seasonChoices } : saved;
    }).filter(visibleItem);
    const warnings = [...new Set([...pageWarnings.values()].flat())];
    const reload = () => button('重新加载', () => void renderRoute());
    const openSeasons = new Set([...listing.querySelectorAll('.card-seasons[open]')].map(seasons => seasons.dataset.seriesKey));
    const content = displayed.length ? grid(displayed, { priorityCount: 6, openSeasons })
      : loadError ? empty('夸克影院暂时不可用', loadError, revisionExpired ? reload() : button('重新加载', () => void load(index)))
        : query && !canAdvance() && !warnings.length ? empty('没有找到匹配的片目', '可用空格分开片名关键词，也可以在片名后加年份。')
          : emptyCatalogPage(filters, canAdvance(), warnings.length, reload());
    if (displayed.length) displayed.forEach((item, i) => { content.children[i].dataset.quarkCardKey = cardKey(item); });
    listing.replaceChildren(content);
    if (warnings.length) listing.append(node('p', warnings.join('；'), 'muted'));
    if (displayed.length && incomplete) listing.append(reload());
    if (changed && scroll) {
      page.scrollIntoView({ block: 'start' });
      $('.poster-link', listing)?.focus({ preventScroll: true });
    }
    updatePager();
  }
  function libraryPath(sourcePage, extra = {}) {
    return `/api/quark/library?${new URLSearchParams({
      category, ...filters, sort, platform: 'all', snapshot: '1', page: sourcePage, netflixPage, netflixRevision,
      ...(catalogRevision ? { catalogRevision } : {}), ...searchArgs, ...extra,
    })}`;
  }
  async function watchScope() {
    if (watchingScope || !catalogRevision) return;
    const revision = catalogRevision;
    const current = () => valid() && catalogRevision === revision && !revisionExpired;
    watchingScope = true;
    scopeNotice.textContent = '正在后台补查更多符合条件的影片…';
    scopeNotice.hidden = false;
    try {
      while (current()) {
        await new Promise(resolve => setTimeout(resolve, 4000));
        if (!current()) return;
        const status = await api(libraryPath(1, { scopeStatus: '1' }));
        if (!current()) return;
        if (status.scopeUpdated) {
          if (currentPage === 0 && !loading && listing.getBoundingClientRect().top >= 0) void renderRoute();
          else scopeNotice.replaceChildren(button('查看新补充的影片', () => void renderRoute(), 'button subtle small'));
          return;
        }
        if (!status.scopePending) break;
      }
      if (current()) scopeNotice.hidden = true;
    } catch {
      if (current()) scopeNotice.hidden = true;
    } finally { watchingScope = false; }
  }
  async function load(index = 0) {
    if (loading || !valid() || index < 0) return;
    if (pages[index]) { display(index); return; }
    loading = true; updatePager(index);
    const requestStamp = stamp;
    const current = () => stamp === requestStamp && valid();
    let scanUntil = performance.now() + 10000;
    let indexing = false, scopePending = false;
    if (!pages.length) listing.replaceChildren(node('p', query ? '正在搜索夸克片库…' : '正在加载夸克影院…', 'loading'));
    loadError = '';
    try {
      while (sourceHasMore && pending().length < pageSize) {
        const data = await api(libraryPath(nextSourcePage));
        if (!current()) return;
        const errors = (data.errors || []).map(error => typeof error === 'string' ? error : error.error || error.message || '目录暂时不可用');
        if (typeof data.genre === 'string') filters.genre = data.genre;
        if (typeof data.country === 'string') filters.country = data.country;
        filterBar.update(data.facets, nextSourcePage);
        if (data.indexing === true) {
          if (!indexing && !pages.length) {
            const pendingIndex = node('p', '正在整理片库，完成后会自动显示影片…', 'loading');
            pendingIndex.setAttribute('role', 'status');
            listing.replaceChildren(pendingIndex);
          }
          const delay = indexing ? 2000 : 1000;
          indexing = true;
          await new Promise(resolve => setTimeout(resolve, delay));
          if (!current()) return;
          continue;
        }
        if (indexing) {
          // Index preparation is separate from the time budget for filling a page.
          scanUntil = performance.now() + 10000;
          indexing = false;
        }
        if (data.unavailable) throw new Error(errors.join('；') || '目录暂时不可用');
        if (typeof data.catalogRevision === 'string') catalogRevision = data.catalogRevision;
        scopePending ||= data.scopePending === true;
        sortNote.textContent = data.sortLabel ? catalogRevision ? data.sortLabel : `${data.sortLabel}，排序针对当前已加载片目。` : '';
        rows = mergeQuarkCatalog(rows, (Array.isArray(data.items) ? data.items : []).map(item => ({ ...item, id: String(item.id), source: 'quark-library', category: item.category || category })), sort, Boolean(catalogRevision));
        items = new Map((dedupeTitles ? groupQuarkTitles(rows) : rows).map(item => [cardKey(item), item]));
        pageWarnings.set(nextSourcePage++, errors);
        if (Number.isSafeInteger(data.netflixPage) && data.netflixPage > 0) netflixPage = data.netflixPage;
        if (typeof data.netflixRevision === 'string') netflixRevision = data.netflixRevision;
        incomplete ||= data.incomplete === true;
        sourceHasMore = !!data.hasMore;
        if (performance.now() >= scanUntil) break;
      }
    } catch (error) {
      if (!current()) return;
      loadError = error.message || '目录暂时不可用';
      if (error.status === 409 && catalogRevision) {
        revisionExpired = incomplete = true;
        pageWarnings.set(nextSourcePage, [loadError]);
      }
    }
    if (!current()) return;
    loading = false;
    const available = revisionExpired ? [] : pending();
    const count = Math.min(available.length, pageSize);
    const found = available.slice(0, sourceHasMore ? wholeRows(count) : count);
    carry = new Map(available.slice(found.length));
    if (found.length) {
      assign(found, index);
      display(index);
    } else if (revisionExpired || !pages.length) display(currentPage);
    else {
      updatePager();
      if (!loadError && sourceHasMore) notify('本轮未找到新的影片，可继续查找下一页。');
    }
    resize();
    if (scopePending) void watchScope();
    if (loadError && pages.length) notify(loadError, true);
  }
  await load();
}

function linkHistoryRow(item, onRemove) {
  const row = node('article', undefined, 'link-history-item');
  const text = node('div'); text.append(node('strong', item.title), node('p', item.url || item.key.slice(5)));
  const remove = button('×', onRemove, 'button subtle small'); remove.setAttribute('aria-label', `移除 ${item.title}`);
  row.append(text, button('继续播放', () => openItem(item, true), 'button small'), remove);
  return row;
}

function renderLibrary(kind) {
  const items = library[kind].filter(visibleItem), history = kind === 'history', stamp = routeVersion;
  const page = section(history ? '接着上次，继续看' : '留给下一次的好故事', `${items.length} 条`);
  if (!items.length) {
    page.append(empty(history ? '还没有观看记录' : '收藏夹还是空的', '从搜索找到一部想看的影片。', button('搜索影片', () => goto('search'), 'button primary')));
    content.replaceChildren(page);
    return;
  }
  const count = $('h2 small', page), search = node('div', undefined, 'library-search'), input = node('input');
  count.setAttribute('aria-live', 'polite');
  input.type = 'search'; input.placeholder = '按片名、年份或来源筛选'; input.autocomplete = 'off';
  input.value = activeTab?.list.input || '';
  input.setAttribute('aria-label', history ? '筛选观看记录' : '筛选我的收藏');
  const reset = button('重置筛选', () => { input.value = ''; filter(); input.focus(); }, 'button subtle');
  search.append(input, reset); page.classList.add('library-page'); $('.section-heading', page).append(search);
  const films = node('div', undefined, 'poster-grid'), links = node('div', undefined, 'link-history');
  const noMatch = empty('没有匹配的记录', '换个关键词，或重置筛选查看全部。');
  const clear = button('清空观看记录', event => void remove(event.currentTarget), 'button subtle danger');
  const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[\s,、:·。._—()《》-]+/g, '');
  const entries = new Map();
  for (const item of items) {
    const link = item.key.startsWith('link:');
    const onRemove = event => void remove(event.currentTarget, item);
    const row = link ? linkHistoryRow(item, onRemove) : card(item, { resume: history, remove: onRemove });
    (link ? links : films).append(row);
    const fields = [item.title, item.year, sourceName(item.source)].map(field => normalize(String(field || '')));
    entries.set(item, { row, fields });
  }
  function filter() {
    const terms = input.value.split(/\s+/).map(normalize).filter(Boolean);
    let matched = 0;
    for (const { row, fields } of entries.values()) {
      row.hidden = !terms.every(term => fields.some(field => field.includes(term)));
      if (!row.hidden) matched++;
    }
    count.textContent = terms.length ? `${matched} / ${entries.size} 条` : `${entries.size} 条`;
    reset.hidden = !input.value;
    clear.hidden = Boolean(input.value);
    noMatch.hidden = matched !== 0;
    films.hidden = !films.querySelector('article:not([hidden])');
    links.hidden = !links.querySelector('article:not([hidden])');
  }
  const current = () => stamp === routeVersion && page.isConnected;
  async function remove(action, item) {
    if (!current() || action.getAttribute('aria-disabled') === 'true') return;
    if (!item && (!history || input.value || !window.confirm('清空所有设备共用的观看记录？收藏会保留。'))) return;
    const row = entries.get(item)?.row;
    action.setAttribute('aria-disabled', 'true');
    try {
      if (history) await historyQueue.catch(error => console.warn('等待记录保存时失败', error));
      await api(`/api/${kind}${item ? '?' + new URLSearchParams({ key: item.key }) : ''}`, { method: 'DELETE' });
      // A late DELETE must never replace a different page or restart a new player.
      if (!current()) return;
      library[kind] = item ? library[kind].filter(record => record.key !== item.key) : [];
      if (!item || entries.size === 1) renderLibrary(kind);
      else {
        const focus = row.contains(document.activeElement);
        const next = row.nextElementSibling || row.previousElementSibling;
        row.remove(); entries.delete(item); filter();
        if (focus) (next && !next.hidden ? $('button', next) : input).focus();
      }
      notify(!item ? '观看记录已清空' : history ? '已移除记录' : '已取消收藏');
    } catch (error) { if (current()) notify(error.message, true); }
    finally { action.removeAttribute('aria-disabled'); }
  }
  input.addEventListener('input', filter); filter();
  page.append(films, links, noMatch);
  if (history) page.append(clear);
  content.replaceChildren(page);
}

async function renderSearch(query, stamp) {
  const form = node('form', undefined, 'search-form');
  const input = node('input'); input.type = 'search'; input.value = query; input.placeholder = '搜索电影、剧集名称'; input.required = true; input.setAttribute('aria-label', '影片名称');
  const submit = node('button', '搜索', 'button primary'); submit.type = 'submit'; form.append(input, submit);
  form.addEventListener('submit', event => { event.preventDefault(); goto('search', { q: input.value.trim() }); });
  const results = node('div'); content.replaceChildren(form, results);
  if (!config.sources.some(source => source.enabled !== false)) {
    results.append(empty('添加影视源，开启搜索', '支持导入 api_site JSON，也可以手动添加 AppleCMS 接口。', button('前往资源设置', () => goto('settings'), 'button primary'))); return;
  }
  if (!query) { results.append(empty('你想看什么？', '输入片名，在已启用的影视源中同时搜索。')); input.focus({ preventScroll: true }); return; }
  results.append(node('div', '正在各个影视源中查找…', 'loading'));
  try {
    const sourcesAtEntry = resourceVersion, hashAtEntry = location.hash;
    const valid = () => stamp === routeVersion && hashAtEntry === location.hash && sourcesAtEntry === resourceVersion;
    const path = `/api/search?${new URLSearchParams({ q: query, progressive: '1' })}`;
    let groups = [];
    const draw = data => {
    groups = mergeGroups(groups, (data.groups || []).filter(visibleItem)); lastSearch = { q: query, groups };
    results.replaceChildren();
    if (data.failedSources?.length) {
      results.append(failuresList(data.failedSources, '影视源', groups.length));
    }
    if (data.allSourcesQuarantined && !groups.length) {
      results.append(unavailableSources(data, button('重新加载', () => goto('search', { q: query }))));
      return;
    }
    const heading = section('搜索结果', `${lastSearch.groups.length} 部影片`);
    const items = groupCards(lastSearch.groups);
    if (data.complete === false) heading.append(node('p', pendingSources(data), 'resource-progress muted'));
    heading.append(items.length ? grid(items, { priorityCount: 6 }) : data.complete === false ? node('p', '正在等待影视源返回影片…', 'muted') : empty('没有找到相关影片', '试试更短的片名，或在设置中检查影视源。')); results.append(heading);
    };
    const cached = resourceSnapshot(path); if (cached) draw(cached);
    await progressiveResults(path, valid, draw);
  } catch (error) { if (stamp === routeVersion) results.replaceChildren(empty('搜索暂时不可用', error.message, button('重试', () => goto('search', { q: query }), 'button'))); }
}

function matchesHomeRecord(data, record) {
  if (!sameContentCategory(data, record)) return false;
  return data.homeGroup ? data.homeGroup.items.some(item => sameSourceItem(item, record)) ||
    record.key === data.homeGroup.key && record.source === data.source :
    data.key === record.key || sameSourceItem(data, record) && data.title === record.title && data.year === record.year && data.type === record.type;
}

function matchesCandidate(target, candidate, item) {
  if (!sameContentCategory(target, item)) return false;
  const group = target.homeGroup;
  if (group?.doubanId && item.douban?.id && group.doubanId !== item.douban.id) return false;
  if (item.key === target.key && item.year === target.year && item.type === target.type) return true;
  // Only an explicit member of the merged home card may have a different
  // title/year/type. Recheck its own metadata against the live response.
  return Boolean(group && group.items.some(member => sameSourceItem(member, candidate) &&
    sameSourceItem(member, item) && member.key === item.key &&
    member.year === item.year && member.type === item.type && sameContentCategory(member, item)));
}

function findCandidates(data) {
  const home = data.homeGroup?.items || browseGroups.find(group => group.items.some(item => sameSourceItem(data, item)))?.items;
  const items = [...(data.candidates || []), ...(home || []), ...(lastSearch.groups.find(group => group.key === data.key)?.items || [])];
  return sourceCandidates(data, items);
}

function loadCandidates(data, stamp) {
  if (data.candidatesPromise) return data.candidatesPromise;
  data.candidates = findCandidates(data);
  data.candidatesPromise = (async () => {
    try {
      const alternatives = await api(`/api/search?${new URLSearchParams({ q: data.title })}`);
      const group = alternatives.groups?.find(item => item.key === data.key && item.year === data.year && item.type === data.type);
      if (group) data.candidates = sourceCandidates(data, mergeGroups([{ key: data.key, items: data.candidates }], [group])[0].items);
      if (stamp === routeVersion && detail === data) renderSources(data, data.candidates);
    } catch (error) {
      if (stamp === routeVersion && detail === data) $('#source-row')?.append(node('span', `其他来源查询失败：${error.message}`, 'muted'));
    }
    return data.candidates;
  })();
  return data.candidatesPromise;
}

async function fetchDetail(candidate, target, flow, stamp, request) {
  let lastError;
  while (candidate && flow.tried.size < 3) {
    flow.tried.add(candidate.source);
    try {
      const data = await api(`/api/detail?${new URLSearchParams({ source: candidate.source, id: candidate.id })}`);
      if (stamp !== routeVersion || request !== playVersion) return null;
      if (target && !sameContentCategory(target, data)) throw new Error('这个来源的影片分类不匹配');
      if (!visibleItem(data)) { leaveAdultScreen(); return null; }
      if (target?.key && (flow.tried.size > 1 || !sameSourceItem(target, candidate)) && !matchesCandidate(target, candidate, data)) throw new Error('这个来源的影片信息不匹配');
      if (target?.homeGroup && matchesCandidate(target, candidate, data)) data.homeGroup = target.homeGroup;
      else if (target?.key && target.key !== data.key && !target.homeGroup && sameSourceItem(target, data) && matchesHomeRecord(data, target)) {
        // A saved version may carry the home card's shared history key.
        data.homeGroup = { key: target.key, items: [target], doubanId: data.douban?.id };
      }
      data.candidates = target ? findCandidates(target) : findCandidates(data);
      if (target?.candidatesPromise) data.candidatesPromise = target.candidatesPromise;
      return data;
    } catch (error) {
      lastError = error;
      if (stamp !== routeVersion || request !== playVersion) return null;
      if (error.adultHidden && target?.category === 'adult') { leaveAdultScreen(); return null; }
      if (!target?.title || flow.tried.size >= 3) break;
      const candidates = await loadCandidates(target, stamp);
      if (stamp !== routeVersion || request !== playVersion) return null;
      candidate = candidates.find(item => !flow.tried.has(item.source));
    }
  }
  throw lastError || new Error('没有可用的其他影视源');
}

function selectionFor(data, reference = {}) {
  const choices = [];
  data.lines.forEach((line, index) => {
    const episode = reference.episodeName ? matchEpisode(line, reference.episodeName, reference.episode || 0) : line.episodes[reference.episode || 0] ? reference.episode || 0 : -1;
    if (episode >= 0 && ['hls', 'mp4'].includes(line.episodes[episode].type)) choices.push({ line: index, episode, direct: true, preferred: reference.source === data.source && index === reference.line || line.name === reference.lineName });
  });
  choices.sort((a, b) => Number(b.direct) - Number(a.direct) || Number(b.preferred) - Number(a.preferred));
  return choices[0] || null;
}

function playPosition(current) {
  if (Number.isFinite(current?.quarkRestartPosition)) return current.quarkRestartPosition;
  if (current?.seekPreview) return current.seekPreview.from;
  if (current?.transcodeLoading || (current?.transcoded && !current.transcodeReady)) return current.position || 0;
  return current?.video?.readyState >= 1 ? (current.transcoded ? current.startPosition || 0 : 0) + current.video.currentTime : current?.position || 0;
}

function playDuration(current) {
  const duration = current?.transcoded ? current.originalDuration : current?.video?.duration;
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

function historyRecord(current) {
  return { ...fieldsOf(current.detail), line: current.line || 0, episode: current.episode || 0, ...(current.detail.homeGroup && current.episodeName ? { episodeName: current.episodeName.slice(0, 200) } : {}), url: current.quarkOnly ? '' : current.originalUrl || current.url, mode: current.mode, ...(current.quarkOnly && current.quarkAsset ? { quarkAsset: current.quarkAsset, episodeName: current.episodeName || '' } : {}), ...(current.mode === 'parser' ? { parser: current.parser || '' } : { position: playPosition(current), duration: playDuration(current) }) };
}

function stopTranscode(id, keepalive = false, strict = false) {
  if (!id) return Promise.resolve();
  const stopped = api('/api/transcode/stop', { method: 'POST', body: { id }, keepalive });
  return strict ? stopped : stopped.catch(error => console.warn('兼容播放任务停止失败', error.message));
}

function pauseCompatibility(current, job) {
  if (player !== current || current.transcodePause || !job && (!current.transcoded || !current.transcodeReady || current.transcodeLoading || current.failed || !current.video.paused || current.video.ended || current.video.error)) return;
  const paused = current.transcodePause = { position: job?.position ?? playPosition(current), id: job?.id ?? current.transcodeId, released: false };
  current.position = paused.position; current.transcodeReady = false; clearTimeout(current.loadTimer);
  delete current.seekPreview; current.quarkPaused = true; current.recovering = false;
  current.compatibilityPhase = 'paused';
  if (hls) hls.stopLoad?.();
  else { current.video.removeAttribute('src'); current.video.load(); }
  current.note.textContent = '已暂停'; current.note.className = 'player-note';
  paused.promise = stopTranscode(paused.id, true, true).then(result => {
    if (typeof result?.stopped !== 'boolean') throw new Error('停止兼容播放未得到确认。');
    paused.released = true;
    if (player === current && current.transcodePause === paused && current.transcodeId === paused.id) current.transcodeId = null;
    return true;
  }).catch(error => {
    paused.error = error; console.warn('暂停后兼容任务停止失败', error.message);
    if (player === current && current.transcodePause === paused && !current.transcodeLoading) { current.note.textContent = '已暂停，但后台任务停止失败，可点击播放重试。'; current.note.className = 'player-note error-message'; }
    return false;
  });
  current.updateClock?.();
}

function playbackPaused(current) {
  if (current.transcodeLoading) return Boolean(current.transcodeResumeCancelled);
  if (current.qualitySwitch) return current.qualitySwitch.paused;
  return Boolean(current.transcodePause || current.video.paused);
}

function resumeVideo(current) {
  if (player !== current) return;
  current.quarkPaused = false;
  if (current.qualitySwitch) { current.qualitySwitch.paused = false; if (current.qualitySwitch.loading) attemptPlay(current, current.mediaVersion); current.updateClock?.(); return; }
  if (current.transcodeLoading) { current.transcodeResumeCancelled = false; current.updateClock?.(); return; }
  if (current.failed || current.transcoded && !current.transcodeId && !current.transcodePause) {
    current.failed = false;
    if (current.transcoded || current.requiresCompatibility) void startCompatibility(current, playPosition(current));
    else if (current.quarkAsset && current.type === 'hls' && current.quarkRefreshing && current.quarkRefreshCancelled && current.canReuseOfficialUrl) {
      // Pause cancelled the pending address refresh. Its response is stale, and the
      // stopped HLS instance needs to be rebuilt before an explicit resume can play.
      current.quarkRefreshing = false;
      delete current.quarkPlaybackRequest;
      current.position = playPosition(current);
      void loadMedia(current, '正在恢复播放…');
    } else if (current.quarkAsset) void playQuark(current, current.quarkAsset);
    else { current.position = playPosition(current); void loadMedia(current, '正在恢复播放…'); }
    return;
  }
  if (current.transcodePause) void startCompatibility(current, current.seekPreview?.position ?? current.transcodePause.position);
  else void current.video.play().catch(error => notify(error.message, true));
}

function pauseVideo(current) {
  if (player !== current) return;
  current.quarkPaused = true;
  if (current.quarkRefreshing) { current.quarkRefreshCancelled = true; current.failed = true; }
  if (current.qualitySwitch) { current.qualitySwitch.paused = true; current.quarkPaused = true; clearTimeout(current.loadTimer); current.note.textContent = '已暂停'; }
  if (current.transcodeLoading) { current.transcodeResumeCancelled = true; current.quarkPaused = true; current.note.textContent = '已暂停'; current.note.className = 'player-note'; }
  const alreadyPaused = current.video.paused; current.video.pause();
  if (current.transcoded && !current.transcodeLoading && (!current.transcodeReady || alreadyPaused) && current.transcodeId) pauseCompatibility(current, { id: current.transcodeId, position: playPosition(current) });
  current.updateClock?.();
}

function compatibilityLabel(current) {
  return current.acceleration === 'vaapi' ? '硬件兼容播放' : '软件兼容播放';
}

async function startCompatibility(current, position = current.seekPreview?.position ?? playPosition(current), automatic = false) {
  if (player !== current || !(current.catalog || current.live) || !(current.quarkAsset ? ['hls', 'mp4', 'mkv', 'webm', 'avi', 'mpegts'] : ['hls', 'mp4']).includes(current.originalType || current.type)) return;
  if (automatic && (current.flow?.transcodeTried || current.quarkPaused || current.transcodePause)) return;
  if (!automatic) {
    current.quarkPaused = false; current.transcodeResumeCancelled = false;
    if (current.quarkRefreshing) { current.quarkRefreshCancelled = true; current.quarkPlaybackRequest?.abort(); current.quarkRefreshing = false; }
  }
  if (automatic) current.flow.transcodeTried = true;
  if (current.manualOfficialQuality && !current.transcoded) {
    const quality = current.quarkQualities?.find(option => option.id === current.quarkQuality);
    current.transcodeQuality = quality?.height > 1080 || /4k/i.test(quality?.label || '') ? 2160 : quality?.height > 720 || /1080/.test(quality?.label || '') ? 1080 : 720;
  }
  delete current.qualitySwitch; delete current.qualityPausing;
  if (!current.transcodePromise) current.request = ++playVersion;
  if (current.catalog && !current.preferences) {
    current.preferences = normalizePreferences(await playbackPreferences(current.detail));
    if (player !== current) return;
  }
  const duration = playDuration(current);
  let target = current.live ? 0 : Math.max(0, Math.min(86400, Number(position) || 0));
  if (duration > 0) target = Math.min(target, Math.max(0, duration - 1));
  current.preferences ||= { ...defaultPreferences };
  if (current.catalog && target === 0 && !current.introHandled) target = Math.max(target, current.preferences.introSeconds);
  if (duration > 0) target = Math.min(target, Math.max(0, duration - 1));
  if (current.transcoded) current.seekPreview = { position: target, from: current.seekPreview?.from ?? playPosition(current) };
  current.pendingTranscodePosition = target;
  if (current.transcodePromise) return current.transcodePromise;
  current.transcodePromise = (async () => {
    while (player === current && current.pendingTranscodePosition !== undefined) {
      const requested = current.pendingTranscodePosition; delete current.pendingTranscodePosition;
      const request = current.request, stamp = current.stamp;
      const valid = () => player === current && current.request === request && playVersion === request && routeVersion === stamp;
      current.position = requested; current.transcodeLoading = true; current.recovering = true; current.failed = false; current.compatibilityErrorCode = null; current.compatibilityPhase = 'preparing';
      const controller = current.transcodeRequest = new AbortController();
      current.updateClock?.();
      clearTimeout(current.loadTimer); clearInterval(current.danmakuTimer); current.danmakuTimer = null;
      if (current.video) current.video.pause();
      if (current.live) {
        livePlayPrompt(current, '正在准备兼容播放…');
        // Release the previous live decoder while the NAS prepares the new stream.
        current.mediaVersion = (current.mediaVersion || 0) + 1;
        clearTimeout(current.stallTimer); delete current.liveWatch;
        if (hls) { hls.destroy(); hls = null; }
        if (current.video?.hasAttribute('src')) { current.video.removeAttribute('src'); current.video.load(); }
      }
      current.note.textContent = current.live ? '正在准备兼容播放…' : '正在准备兼容播放，杜比原片需先检查色彩，请稍候…'; current.note.className = 'player-note';
      setQuarkPlaybackStatus(current, 'loading');
      if (current.compatibilityButton) current.compatibilityButton.disabled = true;
      try {
        const paused = current.transcodePause;
        if (paused) {
          await paused.promise;
          if (!valid()) return;
          if (current.transcodeResumeCancelled) { current.position = current.seekPreview?.from ?? paused.position; delete current.seekPreview; delete current.pendingTranscodePosition; return; }
          if (current.pendingTranscodePosition !== undefined) continue;
          if (current.transcodePause === paused) delete current.transcodePause;
        }
        const body = current.live ? { liveId: current.channel.id, line: current.line, position: 0, speed: 1 } : current.quarkAsset ? { quarkAsset: current.quarkAsset, position: requested, speed: current.preferences.speed } : { ...playbackSelection(current.detail, current.line, current.episode), id: String(current.detail.id), position: requested, speed: current.preferences.speed };
        if (current.live && current.liveStreamId) body.streamId = current.liveStreamId;
        if (current.transcodeQuality) body.quality = current.transcodeQuality;
        if (current.bitmapSubtitle !== undefined) body.bitmapSubtitle = current.bitmapSubtitle;
        let job;
        try { job = await api('/api/transcode/start', { method: 'POST', body, timeoutMs: 90000, signal: controller.signal }); }
        catch (error) {
          if (!valid() || current.transcodeResumeCancelled || !([502, 503, 504].includes(error.status) || ['TimeoutError', 'TypeError'].includes(error.name))) throw error;
          current.note.textContent = '兼容播放启动暂时失败，正在重试一次…';
          current.compatibilityPhase = 'retrying'; current.updateClock?.();
          await new Promise(resolve => setTimeout(resolve, 700));
          if (!valid() || current.transcodeResumeCancelled) throw error;
          job = await api('/api/transcode/start', { method: 'POST', body, timeoutMs: 90000, signal: controller.signal });
        }
        if (!valid()) { await stopTranscode(job.id, true); return; }
        if (!job.id || !mediaUrl(job.url) || job.type !== 'hls' || job.bitmapSubtitle !== body.bitmapSubtitle) { await stopTranscode(job.id, true); throw new Error('兼容播放服务返回了无效的播放任务。'); }
        current.originalUrl ||= current.url; current.originalType ||= current.type;
        const pausedPosition = current.seekPreview?.from ?? current.position;
        Object.assign(current, { transcodeId: job.id, transcoded: true, transcodeReady: false, startPosition: Number(job.startPosition) || 0, originalDuration: Number.isFinite(job.duration) && job.duration > 0 ? job.duration : 0, acceleration: job.acceleration, url: job.url, type: 'hls', usedProxy: false, started: true, position: Number(job.startPosition) || 0, introHandled: true, failed: false, recovering: false });
        current.burnedBitmapSubtitle = job.bitmapSubtitle;
        current.transcodeLoading = false;
        delete current.compatibilityPhase;
        if (current.transcodeResumeCancelled) { delete current.pendingTranscodePosition; pauseCompatibility(current, { id: job.id, position: pausedPosition }); return; }
        if (!current.live && body.speed !== current.preferences.speed) current.pendingTranscodePosition ??= requested;
        if (current.pendingTranscodePosition !== undefined) continue;
        if (current.video) { resetDanmaku(current); loadMedia(current, `正在连接${compatibilityLabel(current)}…`); }
        else mountPlayer(current);
  if (current.proxyButton) current.proxyButton.disabled = true;
        if (current.compatibilityButton) current.compatibilityButton.textContent = '重新兼容播放';
      } catch (error) {
        if (!valid()) { console.warn('离开播放器后兼容任务启动失败', error.message); return; }
        delete current.pendingTranscodePosition; current.failed = true; current.recovering = false;
        if (current.seekPreview) { current.position = current.seekPreview.from; delete current.seekPreview; }
        if (Number.isFinite(current.quarkRestartPosition)) { current.position = current.quarkRestartPosition; delete current.quarkRestartPosition; }
        current.compatibilityErrorCode = error.code;
        const interrupted = current.quarkAsset && current.transcoded && current.mediaPlayed;
        current.compatibilityPhase = current.transcodeResumeCancelled ? 'paused' : interrupted ? 'interrupted' : 'failed';
        current.note.textContent = current.transcodeResumeCancelled ? '已暂停' : interrupted
          ? `兼容播放已中断。点击播放器内的“播放”重试。${error.message}`
          : `兼容播放未启动：${error.message}`;
        current.note.className = current.transcodeResumeCancelled ? 'player-note' : 'player-note error-message'; console.warn('兼容播放启动失败', error.message);
        if (current.live && current.stationFeed && !current.transcodeResumeCancelled) {
          current.failed = false;
          current.flow.transcodeTried = true;
          void recoverLive(current);
          return;
        }
        if (current.live) showLiveFailure(current, '兼容播放未启动');
        if (!current.transcodeResumeCancelled) setQuarkPlaybackStatus(current, 'error');
        if (current.catalog) { renderSources(current.detail, current.detail.candidates || []); renderEpisodes(current.detail); }
      } finally {
        if (current.transcodeRequest === controller) delete current.transcodeRequest;
        current.transcodeLoading = false;
        if (player === current) current.updateClock?.();
        if (player === current && current.compatibilityButton) current.compatibilityButton.disabled = false;
      }
    }
  })().finally(() => { current.transcodePromise = null; });
  return current.transcodePromise;
}

async function withVerificationSlot(work) {
  if (verificationActive < 2) verificationActive++;
  else await new Promise(resolve => verificationQueue.push(resolve));
  try { return await work(); }
  finally { const next = verificationQueue.shift(); if (next) next(); else verificationActive--; }
}

function playbackSelection(data, line, episode) {
  return { source: data.source, id: data.id, line, episode };
}

function playbackKey(data, line, episode) {
  return JSON.stringify([config.sources.find(item => item.id === data.source)?.api, data.source, data.id, line, episode, data.lines[line]?.episodes[episode]?.url]);
}

function checkSelection(data, line, episode, valid = () => true) {
  const selected = data.lines[line]?.episodes[episode];
  if (!selected || !['hls', 'mp4'].includes(selected.type)) return Promise.resolve({ playable: false, error: '这条线路没有可直接播放的视频' });
  const key = playbackKey(data, line, episode);
  const cached = playabilityCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.promise || Promise.resolve(cached.result);
  const entry = { expires: Infinity };
  const work = async () => {
    if (!valid()) { entry.expires = 0; entry.promise = null; return { playable: false, cancelled: true }; }
    let result;
    try { result = await api(`/api/playability?${new URLSearchParams(playbackSelection(data, line, episode))}`, { timeoutMs: 25000 }); }
    catch (error) { result = { playable: false, error: error.message }; }
    if (entry.reported) return entry.result;
    entry.result = result; entry.expires = Date.now() + (result.playable ? 300000 : 60000); entry.promise = null;
    return result;
  };
  entry.promise = withVerificationSlot(work);
  playabilityCache.set(key, entry);
  if (playabilityCache.size > 2000) playabilityCache.delete(playabilityCache.keys().next().value);
  return entry.promise;
}

function verificationReference(data) {
  if (player?.detail === data) return player;
  return data.selectionReference || { source: data.source, line: data.selectedLine, episode: 0, episodeName: data.lines[data.selectedLine]?.episodes[0]?.name };
}

function verifyOptions(data, candidates) {
  const reference = verificationReference(data);
  const choices = sourceCandidates(data, candidates);
  if (!choices.some(item => item.source === data.source && String(item.id) === String(data.id))) choices.unshift(data);
  const signature = JSON.stringify([playVersion, config.sources, reference.episodeName, reference.episode, choices.map(item => [item.source, item.id])]);
  if (data.verification?.signature === signature) return;
  const state = { signature, sources: new Map(), lines: new Map(), pending: choices.length };
  const stamp = routeVersion, request = playVersion;
  data.verification = state;
  const valid = () => detail === data && data.verification === state && stamp === routeVersion && request === playVersion;
  for (const candidate of choices) void (async () => {
    if (!valid()) return;
    try {
      const own = candidate.source === data.source && String(candidate.id) === String(data.id);
      const item = own ? data : await withVerificationSlot(() => valid() ? api(`/api/detail?${new URLSearchParams({ source: candidate.source, id: candidate.id })}`, { timeoutMs: 10000 }) : null);
      if (!valid() || !matchesCandidate(data, candidate, item)) return;
      const preferred = selectionFor(item, reference);
      const indexes = item.lines.map((_line, index) => index).sort((first, second) => Number(second === preferred?.line) - Number(first === preferred?.line));
      for (const line of indexes) {
        const episode = matchEpisode(item.lines[line], reference.episodeName, reference.episode || 0);
        if (episode < 0 || !valid()) continue;
        const result = await checkSelection(item, line, episode, valid);
        if (!valid()) return;
        if (result.playable) {
          state.sources.set(`${candidate.source}:${candidate.id}`, candidate);
          if (own) state.lines.set(line, episode);
          renderSources(data, data.candidates || candidates); renderEpisodes(data);
          if (!own) break;
        }
      }
    } catch (error) { if (valid()) console.warn('候选线路验证失败', error.message); }
    finally {
      state.pending--;
      if (valid()) { renderSources(data, data.candidates || candidates); renderEpisodes(data); }
    }
  })();
}

function reportPlayback(current, status) {
  if (player !== current || !current.catalog || current.transcoded || current.quarkAsset || current.playabilityReported === status) return;
  current.playabilityReported = status;
  const key = playbackKey(current.detail, current.line, current.episode);
  const entry = playabilityCache.get(key) || {};
  entry.reported = true; entry.promise = null; entry.result = { playable: status === 'ok', checkedAt: Date.now() }; entry.expires = Date.now() + (status === 'ok' ? 300000 : 60000);
  playabilityCache.set(key, entry);
  if (status === 'error') {
    const state = current.detail.verification;
    state?.lines.delete(current.line);
    if (!state?.lines.size) state?.sources.delete(`${current.detail.source}:${current.detail.id}`);
    renderSources(current.detail, current.detail.candidates || []); renderEpisodes(current.detail);
  }
  void api('/api/playability/report', { method: 'POST', body: { ...playbackSelection(current.detail, current.line, current.episode), status } }).catch(error => console.warn('影片线路结果未同步', error.message));
}

async function openDetail(source, id, stamp, restoring = false) {
  if (source === 'quark-library') { goto('quark-detail', { id }); return; }
  content.replaceChildren(node('div', '正在读取影片与播放线路…', 'loading'));
  const request = ++playVersion;
  const cached = [...lastSearch.groups, ...browseGroups].flatMap(group => group.items.map(item => ({ ...item, key: item.key || group.key }))).find(item => item.source === source && String(item.id) === String(id));
  const target = openingItem?.source === source && String(openingItem.id) === String(id) ? openingItem : cached || library.history.find(item => item.source === source && String(item.id) === String(id)) || library.favorites.find(item => item.source === source && String(item.id) === String(id));
  detailTarget = target || null;
  openingItem = null;
  if (target && !visibleItem(target)) { leaveAdultScreen(); return; }
  const flow = { tried: new Set() };
  let data;
  try { data = await fetchDetail({ source, id }, target, flow, stamp, request); }
  catch (error) {
    if (stamp !== routeVersion || request !== playVersion) return;
    if (error.adultHidden) { leaveAdultScreen(); return; }
    if (!target) throw error;
    detail = { ...target, source, id, lines: [], selectedLine: 0 };
    renderDetail(detail, findCandidates(target));
    $('#player-host').replaceChildren(empty('自动尝试已结束', `${error.message}。请手动切换影视源。`));
    return;
  }
  if (!data || stamp !== routeVersion || request !== playVersion) return;
  detail = data;
  const saved = library.history.find(record => matchesHomeRecord(data, record));
  const selected = selectionFor(data, saved || {});
  detail.selectedLine = selected?.line || 0;
  renderDetail(data, findCandidates(data));
  void loadCandidates(data, stamp);
  if (restoring) return;
  if (selected) void startEpisode(data, selected.line, selected.episode, saved?.position || 0, flow);
  else {
    const note = node('p', saved ? '未匹配到保存的剧集，请选择播放线路和剧集。' : '这个来源没有可播放剧集。', 'player-note');
    $('#player-host').replaceChildren(note);
    if (!data.lines.some(line => line.episodes.length)) {
      player = { detail: data, line: saved?.line || 0, episode: saved?.episode || 0, position: saved?.position || 0, started: false, catalog: true, stamp, request: playVersion, flow, note };
      void recoverPlayback(player);
    }
  }
}

async function openQuarkDetail(id, stamp, restoring = false) {
  const data = await api(`/api/quark/library/detail?${new URLSearchParams({ id })}`); if (stamp !== routeVersion) return;
  const saved = library.history.find(record => record.source === 'quark-library' && String(record.id) === String(data.id));
  const episode = restoring ? activeTab?.detail?.episode ?? saved?.episode : saved?.episode;
  detail = data; data.selectedLine = 0; data.selectedEpisode = Number.isInteger(episode) && data.lines[0]?.episodes[episode] ? episode : 0; renderDetail(data, []);
  const state = { resources: [], files: [], version: 0 };
  if (data.selectedEpisode === (saved?.episode ?? 0) && /^[a-f0-9]{32}$/.test(saved?.quarkAsset || '')) state.ready = { assetId: saved.quarkAsset, name: saved.episodeName || '已转存文件', position: saved.position || 0, duration: saved.duration || 0, status: 'ready', saved: true, resume: true };
  mountQuarkStub(data, state, data.selectedEpisode, !restoring);
}

function mountQuarkStub(data, state = { resources: [], files: [], version: 0 }, episode = 0, automatic = true) {
  const request = ++playVersion; void stopPlayer(false);
  const host = $('#player-host'), note = node('p', '匹配当前影片或剧集后自动转存并整理名称；匹配不明确时请选择视频文件，准备完成后点击夸克播放。', 'player-note'); host.replaceChildren(note);
  data.selectedEpisode = episode; const select = $('[aria-label="夸克当前集数"]'); if (select) select.value = String(episode);
  player = { detail: data, line: 0, episode, episodeName: data.lines[0]?.episodes[episode]?.name || '选择文件', position: 0, started: false, catalog: true, quarkOnly: true, mode: 'direct', flow: { tried: new Set(), quarkAutomatic: automatic }, stamp: routeVersion, request, quarkState: state, note };
  mountQuark(player);
}

function renderDetail(data, candidates) {
  const summary = node('section', undefined, 'detail-summary');
  const posterUrl = posterFor(data);
  if (posterUrl) summary.append(posterImage(data, posterUrl, true, 'detail-poster'));
  const info = node('div', undefined, 'detail-info');
  info.append(node('h2', displayTitle(data)), node('p', `${data.year || '年份未知'} · ${data.typeName || typeLabel(data.type)} · ${sourceName(data.source)}`, 'meta'));
  const ratings = node('div', '正在读取评分…', 'film-ratings'); ratings.setAttribute('aria-live', 'polite'); info.append(ratings);
  if (data.description && data.description.length > 160) {
    const description = node('details', undefined, 'detail-description');
    description.append(node('summary', '剧情简介'), node('p', data.description)); info.append(description);
  } else if (data.description) info.append(node('p', data.description, 'detail-description'));
  else if (data.source === 'quark-library') info.append(node('p', '暂无中文简介，可参考上映年份和类型。', 'detail-description'));
  if (data.source === 'quark-library' && data.originalDescription) { const original = node('details'); original.className = 'detail-original-description'; original.append(node('summary', '查看原文简介'), node('p', data.originalDescription, 'muted')); info.append(original); }
  const actions = node('div', undefined, 'detail-actions');
  const history = library.history.find(record => record.source === data.source && matchesHomeRecord(data, record));
  const start = button(history ? `继续播放 · ${formatTime(history.position || 0)}` : '▷ 播放第一集', () => {
    const selected = selectionFor(data, history || {});
    if (selected) void startEpisode(data, selected.line, selected.episode, history?.position || 0);
  }, 'button primary');
  start.disabled = !data.lines.some(line => line.episodes.length);
  const favorite = button('', () => void toggleFavorite(data, favorite)); updateFavoriteButton(data, favorite);
  if (data.source !== 'quark-library') actions.append(start);
  if (activeTab) actions.append(button(tabLabels[activeTab.name], returnToList, 'button subtle'));
  else if (data.source === 'quark-library') actions.append(button('返回夸克影院', returnToList, 'button subtle'));
  actions.append(favorite); info.append(actions); summary.append(info);
  if (data.source === 'quark-library') {
    if (data.lines[0]?.episodes.length > 1) {
      const field = node(tvMode ? 'div' : 'label', '当前集数', 'quark-episode-choice'), select = node('select'); select.setAttribute('aria-label', '夸克当前集数');
      data.lines[0].episodes.forEach((episode, index) => { const option = node('option', episode.name); option.value = String(index); select.append(option); }); select.value = String(data.selectedEpisode || 0);
      select.addEventListener('change', () => mountQuarkStub(data, { resources: [], files: [], version: 0 }, Number(select.value))); field.append(select); info.append(field);
      mountTvQuarkChoice(select, '选择集数');
    }
    const quark = node('div'); quark.id = 'quark-resources'; const host = node('div', undefined, 'player-host quark-player-host'); host.id = 'player-host';
    content.replaceChildren(summary, quark, host); void renderRatings(data, ratings); return;
  }
  const layout = node('div', undefined, 'watch-layout');
  const host = node('div', undefined, 'player-host'); host.id = 'player-host';
  const placeholder = node('div', undefined, 'player-surface');
  const placeholderContent = node('div', undefined, 'player-placeholder'); placeholderContent.append(node('span', '▷'), node('h3', '选一集，开始你的观影时间'), node('p', '观看进度会自动保存', 'muted')); placeholder.append(placeholderContent); host.append(placeholder);
  const episodes = node('aside', undefined, 'episode-panel'); episodes.id = 'episodes';
  layout.append(host, episodes);
  const sources = node('div', undefined, 'source-row'); sources.id = 'source-row';
  content.replaceChildren(summary, layout, sources);
  renderEpisodes(data); renderSources(data, candidates);
  void renderRatings(data, ratings);
}

async function renderRatings(data, host) {
  const provider = data.tmdb ? 'TMDB' : '豆瓣';
  const searchUrl = data.tmdb ? httpUrl(data.tmdb.url) : `https://search.douban.com/movie/subject_search?${new URLSearchParams({ search_text: data.title, cat: '1002' })}`;
  const lookup = () => externalLink(data.tmdb ? '在 TMDB 查看 ↗' : '在豆瓣查找 ↗', searchUrl, 'rating-search');
  try {
    const result = await (data.ratingsPromise ||= api(`/api/ratings?${new URLSearchParams({ source: data.source, id: data.id })}`));
    if (detail !== data || !host.isConnected) return;
    host.replaceChildren();
    const scores = node('div', undefined, 'rating-scores');
    const value = data.tmdb ? result.tmdb : result.douban;
    const valid = Number.isFinite(value?.score) && value.score >= 0 && value.score <= 10;
    const badge = valid && httpUrl(value.url) ? externalLink(`${provider} ${value.score.toFixed(1)}`, value.url, 'rating-score') : node('span', valid ? `${provider} ${value.score.toFixed(1)}` : `暂无${provider}评分`, 'rating-score');
    if (valid && Number.isFinite(value.votes) && value.votes > 0) badge.title = `${Math.floor(value.votes).toLocaleString('zh-CN')} 人评分`;
    scores.append(badge); if (!valid && searchUrl) scores.append(lookup());
    host.append(scores);
    if (valid) host.append(node('small', value.attribution || (data.tmdb ? '评分由 TMDB 提供' : '豆瓣评分由影视源提供，可能存在更新延迟。'), 'rating-attribution'));
    if (result.errors?.length) host.append(node('small', result.errors.map(error => typeof error === 'string' ? error : error.error || error.message || '评分来源暂时不可用').join('；'), 'muted'));
  } catch (error) {
    if (detail === data && host.isConnected) host.replaceChildren(node('span', `暂无${provider}评分：${error.message}`, 'muted'), ...(searchUrl ? [lookup()] : []));
  }
}

function updateFavoriteButton(data, element) {
  const saved = library.favorites.some(item => matchesHomeRecord(data, item));
  element.textContent = saved ? '★ 已收藏' : '☆ 收藏'; element.setAttribute('aria-pressed', String(saved));
  element.className = `button${saved ? ' selected' : ''}`;
}

async function toggleFavorite(data, element) {
  element.disabled = true;
  try {
    const favorite = library.favorites.find(item => matchesHomeRecord(data, item));
    if (favorite) {
      await api(`/api/favorites?${new URLSearchParams({ key: favorite.key })}`, { method: 'DELETE' }); library.favorites = library.favorites.filter(item => item.key !== favorite.key);
    } else { const record = fieldsOf(data); await api('/api/favorites', { method: 'POST', body: record }); library.favorites.unshift(record); }
    updateFavoriteButton(data, element);
  } catch (error) { notify(error.message, true); }
  finally { element.disabled = false; }
}

function renderEpisodes(data) {
  const panel = $('#episodes'); if (!panel) return;
  panel.replaceChildren(node('h3', '播放线路与选集'));
  if (!data.lines.length) { panel.append(node('p', '这个来源暂时没有播放线路。', 'muted')); return; }
  const verified = data.verification?.lines || new Map();
  if (!verified.size) { panel.append(node('p', data.verification?.pending ? '正在验证当前剧集的可播放线路…' : '当前剧集暂无已验证可播放线路。', 'muted')); return; }
  if (!verified.has(data.selectedLine)) data.selectedLine = verified.keys().next().value;
  const tabs = node('div', undefined, 'line-tabs');
  data.lines.forEach((line, index) => {
    if (!verified.has(index)) return;
    const tab = button(line.name || `线路 ${index + 1}`, () => {
      const old = player;
      data.selectedLine = index; renderEpisodes(data);
      if (old?.detail === data) {
        const match = matchEpisode(line, old.episodeName, old.episode);
        if (match < 0) { void stopPlayer(); notify('这条线路没有对应剧集，请重新选集。'); }
        else void startEpisode(data, index, match, playPosition(old), { tried: new Set(), quarkAutomatic: false });
      }
    }, `button small${index === data.selectedLine ? ' selected' : ''}`);
    tab.setAttribute('aria-pressed', String(index === data.selectedLine)); tabs.append(tab);
  });
  panel.append(tabs);
  const episodes = node('div', undefined, 'episode-grid');
  const line = data.lines[data.selectedLine];
  line?.episodes.forEach((episode, index) => {
    const selected = player?.detail === data && player.line === data.selectedLine && player.episode === index;
    const item = button(episode.name || `第 ${index + 1} 集`, () => void startEpisode(data, data.selectedLine, index), `button${selected ? ' selected' : ''}`);
    item.title = episode.name; item.setAttribute('aria-pressed', String(selected)); episodes.append(item);
  });
  panel.append(episodes.childElementCount ? episodes : node('p', '这条线路没有剧集。', 'muted'));
}

function matchEpisode(line, name, index) {
  const named = line?.episodes.findIndex(episode => String(episode.name).trim() === String(name).trim()) ?? -1;
  return named >= 0 ? named : line?.episodes[index] ? index : -1;
}

function renderSources(data, candidates) {
  const row = $('#source-row'); if (!row) return;
  data.candidates = candidates;
  verifyOptions(data, candidates);
  row.replaceChildren(node('span', '切换影视源', 'meta'));
  const unique = [...data.verification.sources.values()];
  for (const candidate of unique) {
    const selected = candidate.source === data.source && String(candidate.id) === String(data.id);
    const version = unique.some(other => other !== candidate && other.source === candidate.source);
    const label = version ? `${sourceName(candidate.source)} · ${candidate.title}` : sourceName(candidate.source);
    const item = button(label, () => void switchSource(data, candidate), `button${selected ? ' selected' : ''}`);
    item.disabled = selected; item.setAttribute('aria-pressed', String(selected)); row.append(item);
  }
  if (data.verification.pending) row.append(node('span', '正在验证可播放来源…', 'muted'));
  else if (!unique.length) row.append(node('span', '暂无已验证可播放来源', 'muted'));
  if (unique.length <= 1) row.append(button('查找其他来源', () => goto('search', { q: data.title }), 'button subtle'));
}

async function switchSource(oldDetail, candidate, flow = { tried: new Set(), quarkAutomatic: false }) {
  const old = player;
  const position = playPosition(old);
  const stamp = routeVersion;
  const request = ++playVersion;
  const reference = { source: oldDetail.source, line: old?.line ?? oldDetail.selectedLine, lineName: oldDetail.lines[old?.line ?? oldDetail.selectedLine]?.name, episode: old?.episode || 0, episodeName: old?.episodeName };
  void stopPlayer(false);
  $('#player-host')?.replaceChildren(node('div', '正在切换影视源…', 'loading'));
  try {
    const data = await fetchDetail(candidate, oldDetail, flow, stamp, request);
    if (!data || stamp !== routeVersion || request !== playVersion || detail !== oldDetail) return;
    const selected = selectionFor(data, reference);
    data.selectedLine = selected?.line || 0;
    detail = data; renderDetail(data, findCandidates(oldDetail));
    history.replaceState(history.state, '', `#detail?${new URLSearchParams({ source: data.source, id: data.id })}`);
    if (activeTab?.detail) activeTab.detail.hash = location.hash;
    if (selected) void startEpisode(data, selected.line, selected.episode, position, flow);
    else { $('#player-host').replaceChildren(empty('请重新选集', '这个来源没有对应剧集，请手动选择播放线路和剧集。')); notify('这个来源没有对应剧集，请重新选集。'); }
  } catch (error) {
    if (stamp !== routeVersion || request !== playVersion) return;
    renderDetail(oldDetail, findCandidates(oldDetail)); $('#player-host').replaceChildren(empty('自动尝试已结束', `${error.message}。请手动切换影视源或重试选集。`));
  }
}

async function renderLive(params, stamp) {
  const managed = managedIptv(), iptv = managed && tvMode;
  const page = section('电视直播');
  page.classList.add('live-page');
  if (iptv) page.classList.add('iptv-live');
  const controls = node('div', undefined, 'browse-controls');
  const refresh = button('刷新频道', () => void loadChannels(true), 'button small'); controls.append(refresh); page.append(controls);
  const feedback = node('div', undefined, 'live-feedback'); page.append(feedback);
  const layout = node('div', undefined, 'watch-layout live-layout');
  const watch = node('div', undefined, 'live-watch');
  const host = node('div', undefined, 'player-host'); host.id = 'player-host';
  const preview = empty('选择频道开始播放', tvMode ? '上下选择频道' : '选择频道后可以切换线路，或单独重新检测本台。');
  let previewNumber, previewTitle, previewMeta;
  if (tvMode) {
    preview.classList.add('live-preview');
    previewNumber = node('span', '电视直播', 'live-preview-number');
    previewTitle = $('h3', preview); previewTitle.classList.add('live-preview-title');
    previewMeta = $('p', preview); previewMeta.classList.add('live-preview-meta');
    const hints = node('div', undefined, 'live-preview-hints');
    for (const [key, action] of [['确定', '全屏播放'], ['→', '预览']]) {
      const hint = node('span'); hint.append(node('kbd', key), action); hints.append(hint);
    }
    preview.prepend(previewNumber); preview.append(hints);
  }
  host.append(preview);
  const lines = node('div', undefined, 'source-row'); lines.id = 'live-lines'; watch.append(host, lines);
  const guide = node('div', undefined, 'iptv-guide');
  const guideTitle = node('strong'), guideNow = node('span'), guideNext = node('span'), logo = node('img');
  if (iptv) {
    logo.alt = ''; logo.hidden = true; logo.addEventListener('error', () => { logo.hidden = true; });
    guide.append(logo, guideTitle, guideNow, guideNext);
    watch.append(guide);
  }
  const panel = node('aside', undefined, 'episode-panel channel-panel');
  const heading = node('h3', '频道'); panel.append(heading);
  const favorites = new Set(iptv ? iptvSavedIds(iptvKeys.favorites) : []);
  let recent = iptv ? iptvSavedIds(iptvKeys.recent) : [];
  const categoryChoices = managed ? ['', '收藏', '最近'] : ['', '卫视', '央视', '地方', '体育', '少儿', '新闻·教育', '其他'];
  const previous = (!params.has('category') || params.get('category') === livePosition?.category) && !params.has('id') ? livePosition : null;
  let liveCategory = iptv ? params.get('category') || previous?.category || '' : !managed && categoryChoices.includes(params.get('category')) ? params.get('category') : previous?.category || '';
  const categories = node('div', undefined, iptv ? 'live-category-tabs iptv-groups' : 'live-category-tabs');
  categories.setAttribute('aria-label', iptv ? '频道分组' : '直播频道分类');
  function makeCategory(category) {
    const tab = button(category || '全部', () => {
      liveCategory = category; group.value = ''; lastCard = undefined; updateCategories(); drawChannels();
      if (iptv) {
        list.scrollTop = 0;
        if (!document.fullscreenElement) tvAim($('.channel-card', list) || tab);
      }
      const query = new URLSearchParams(location.hash.split('?')[1] || ''); if (category) query.set('category', category); else query.delete('category');
      history.replaceState(null, '', `#live${query.toString() ? `?${query}` : ''}`);
    }, 'button small'); tab.dataset.category = category; categories.append(tab);
  }
  if (!managed || iptv) categoryChoices.forEach(makeCategory);
  function updateCategories() {
    for (const tab of categories.children) {
      const selected = tab.dataset.category === liveCategory;
      if (tab.getAttribute('aria-pressed') === String(selected)) continue;
      tab.classList.toggle('selected', selected); tab.setAttribute('aria-pressed', String(selected));
    }
  }
  updateCategories();
  const group = node('select'); group.setAttribute('aria-label', '频道分组');
  const list = node('div', undefined, 'channel-list'); list.setAttribute('aria-label', '可播放直播频道');
  if (iptv) {
    layout.append(categories);
    const hints = node('div', '← 分组　→ 预览　确定 全屏　长按确定 收藏', 'iptv-hints');
    page.append(hints);
  } else {
    if (!managed) panel.append(categories);
    panel.append(group);
  }
  panel.append(list); layout.append(watch, panel); page.append(layout); content.replaceChildren(page);
  let firstList = true;
  let channels = [], loadingVersion = 0;
  let lastCard, directorySources, retryTimer, selectedCard, rows = [], cards = new Map();
  const byId = new Map(), numbers = new Map();
  function showPreview(id) {
    if (!tvMode) return;
    const channel = byId.get(id);
    if (iptv) {
      const current = channel || player?.channel;
      guide.hidden = !current;
      if (current) {
        const label = (player?.channel.id === current.id ? '正在播放 · ' : '') + current.name;
        const now = '正在播出　' + (current.now || '暂无节目单');
        const next = '接下来　　' + (current.next || '暂无预告');
        if (guideTitle.textContent !== label) guideTitle.textContent = label;
        if (guideNow.textContent !== now) guideNow.textContent = now;
        if (guideNext.textContent !== next) guideNext.textContent = next;
        const icon = current.logo?.startsWith('/api/live/logo?') ? current.logo : '';
        if (icon !== (logo.getAttribute('src') || '')) {
          logo.hidden = !icon;
          if (icon) logo.src = icon;
          else logo.removeAttribute('src');
        }
      }
    }
    if (!preview.isConnected) return;
    const number = channel ? '频道 ' + numbers.get(id) : '电视直播';
    const title = channel?.name || '选择频道开始播放';
    const meta = channel ? [channel.category || channel.group, cards.get(id)?.badge.textContent].filter(Boolean).join(' · ') : '上下选择频道';
    if (previewNumber.textContent !== number) previewNumber.textContent = number;
    if (previewTitle.textContent !== title) previewTitle.textContent = title;
    if (previewMeta.textContent !== meta) previewMeta.textContent = meta;
  }
  list.addEventListener('focusin', event => {
    lastCard = event.target.closest('.channel-card')?.dataset.channel;
    showPreview(lastCard);
  });
  const remember = () => {
    clearTimeout(retryTimer);
    if (list.isConnected && channels.length) livePosition = { category: liveCategory, group: group.value, scroll: list.scrollTop, focus: lastCard };
  };
  let restoredChannel = false;
  const rank = item => item.streams.some(s => s.status === 'ok') ? 0 : item.streams.some(s => s.status === 'unknown') ? 1 : 2;
  const inGroup = (item, name) => item.group === name || item.groups?.includes(name);
  const visibleChannels = () => {
    if (iptv && liveCategory === '收藏') return channels.filter(item => favorites.has(item.id));
    if (iptv && liveCategory === '最近') return recent.map(id => byId.get(id)).filter(Boolean);
    if (iptv) return liveCategory ? channels.filter(item => inGroup(item, liveCategory)) : channels;
    const selectedGroup = group.value;
    const available = selectedGroup ? channels.filter(item => inGroup(item, selectedGroup)) : channels;
    return liveCategory ? available.filter(item => item.category === liveCategory || liveCategory === '央视' && /^CCTV[-\s]*\d/i.test(item.name)) : available;
  };
  function markSelected(id) {
    if (iptv && id) showPreview(document.activeElement?.closest('.channel-card')?.dataset.channel || id);
    const card = cards.get(id)?.item;
    if (selectedCard === card) return;
    if (selectedCard) { selectedCard.classList.remove('selected'); selectedCard.setAttribute('aria-pressed', 'false'); }
    if (card) { card.classList.add('selected'); card.setAttribute('aria-pressed', 'true'); }
    selectedCard = card;
  }
  const selectCategory = value => {
    categories.querySelectorAll('button').forEach(item => { if (item.dataset.category === value) item.click(); });
  };
  function rememberWatched(id) {
    if (!iptv || recent[0] === id) return;
    recent = [id, ...recent.filter(item => item !== id)].slice(0, 20);
    try { localStorage.setItem(iptvKeys.recent, JSON.stringify(recent)); } catch {}
    if (liveCategory === '最近') drawChannels();
  }
  function toggleFavorite(id) {
    if (!byId.has(id)) return;
    if (favorites.has(id)) favorites.delete(id); else favorites.add(id);
    let saved = true;
    try { localStorage.setItem(iptvKeys.favorites, JSON.stringify([...favorites])); } catch { saved = false; }
    cards.get(id)?.item.classList.toggle('favorite', favorites.has(id));
    if (liveCategory === '收藏') drawChannels();
    liveRemote.message((favorites.has(id) ? '已收藏 ' : '已取消收藏 ') + byId.get(id).name + (saved ? '' : '（仅本次有效）'));
  }
  liveRemote = createLiveRemote({ stamp, host, getChannels: () => channels, visibleChannels, numbers, markSelected,
    iptv, toggleFavorite, rememberWatched, favorites,
    getCard: id => cards.get(id)?.item, getLastCard: () => lastCard, playCard,
    categoryChoices, getCategory: () => liveCategory, selectCategory, retry: probeChannel, remember });
  let probingId;
  function playCard(id, fullscreen) {
    const channel = byId.get(id);
    if (!channel) return liveRemote.message('频道暂不可用，请换台或重新检测');
    restoredChannel = true;
    if ((fullscreen || iptv) && player?.live && player.channel.id === id && player.video && !player.failed && !player.video.error) {
      tvAim(player.video);
      if (player.liveWatch?.needsGesture) attemptPlay(player, player.mediaVersion);
      if (fullscreen) void enterLiveFullscreen(player.liveFrame);
      return;
    }
    const line = preferredLiveLine(channel);
    if (line < 0) void probeChannel(id, fullscreen);
    else void startLiveChannel(channel, line, stamp, undefined, fullscreen);
  }
  async function probeChannel(id, fullscreen = false) {
    if (probingId || stamp !== routeVersion) return;
    probingId = id;
    const active = player, sources = JSON.stringify(config.liveSources);
    let waiting, failure;
    if (fullscreen && !active) {
      waiting = node('div', undefined, 'player-frame live-frame');
      waiting.tabIndex = -1;
      waiting.append(node('div', '正在检测 ' + byId.get(id).name + '…', 'player-surface loading'));
      host.replaceChildren(waiting);
      tvAim(waiting);
    } else liveRemote.message('正在重新检测本台线路…', 35000);
    if (fullscreen) {
      if (active) tvAim(active.video || active.liveFrame);
      void enterLiveFullscreen(waiting || active.liveFrame);
    }
    try {
      const result = await api('/api/live/probe?catalog=1', { method: 'POST', body: { id }, timeoutMs: 60000 });
      if (stamp !== routeVersion || sources !== JSON.stringify(config.liveSources)) return;
      const channel = result.channels.find(item => item.id === id);
      void loadChannels(false, result);
      if (active !== player) return;
      const line = channel ? preferredLiveLine(channel) : -1;
      if (line >= 0) void startLiveChannel(channel, line, stamp);
      else failure = '暂时没有可播放的线路，请稍后重试或换台';
    } catch (error) {
      failure = error.message;
    } finally {
      probingId = undefined;
      if (stamp === routeVersion && active === player) {
        if (waiting?.isConnected) {
          host.replaceChildren(preview);
          liveRemote.focusList(id);
        }
        if (failure) liveRemote.message(failure);
      }
    }
  }
  function makeCard({ id, name, group, logo }) {
    const item = button('', () => playCard(id, tvMode), 'channel-card channel-button');
    item.dataset.channel = id;
    item.setAttribute('aria-label', '播放频道 ' + name);
    item.setAttribute('aria-pressed', 'false');
    const cover = node('span', undefined, 'channel-cover');
    const badge = node('span', undefined, 'channel-badge');
    const caption = node('span', undefined, 'channel-caption');
    caption.append(node('strong', name));
    if (tvMode) {
      cover.append(node('span', String(numbers.get(id)), 'live-number'));
      if (iptv && favorites.has(id)) item.classList.add('favorite');
    } else {
      const fallback = node('span', undefined, 'channel-fallback');
      fallback.append(node('small', 'TV'), node('span', name)); cover.append(fallback);
      const url = managed && logo?.startsWith('/api/live/logo?') ? logo : httpUrl(logo);
      if (url) {
        const image = node('img'); image.src = url; image.alt = ''; image.loading = 'lazy'; image.decoding = 'async'; image.referrerPolicy = 'no-referrer';
        image.addEventListener('load', () => { fallback.hidden = true; });
        image.addEventListener('error', () => { image.remove(); fallback.hidden = false; }); cover.append(image);
      }
      caption.append(node('small', group || '电视直播'));
    }
    cover.append(badge); item.append(cover, caption);
    return { item, badge, name, group, logo };
  }
  function drawChannels() {
    const visible = visibleChannels(), count = '频道 · ' + visible.length;
    if (heading.textContent !== count) heading.textContent = count;
    const focused = document.activeElement?.closest('.channel-card')?.dataset.channel;
    const focusIndex = cards.get(focused)?.index;
    const nextCards = new Map(), ordered = [];
    for (const channel of visible) {
      let card = cards.get(channel.id);
      if (!card || card.name !== channel.name || !tvMode && (card.group !== channel.group || card.logo !== channel.logo)) card = makeCard(channel);
      if (iptv) {
        const number = $('.live-number', card.item), label = String(numbers.get(channel.id));
        if (number.textContent !== label) number.textContent = label;
      }
      const stream = channel.streams[preferredLiveLine(channel)];
      const label = stream ? liveQualityLabel(stream) || '可播放' : rank(channel) === 1 ? '待检测' : '重试';
      const title = stream ? liveQualityDescription(stream) : '选择后优先检测本台';
      if (card.badge.textContent !== label) card.badge.textContent = label;
      if (card.badge.title !== title) card.badge.title = title;
      card.index = nextCards.size;
      nextCards.set(channel.id, card);
      ordered.push(card.item);
    }
    cards = nextCards;
    if (!ordered.length) {
      const text = iptv && liveCategory === '收藏' ? '在频道上长按确定键，即可加入收藏。' :
        iptv && liveCategory === '最近' ? '播放过的频道会显示在这里。' :
        liveCategory ? '“' + liveCategory + '”暂无可用频道，后台会继续探测。' : '没有可用频道。';
      ordered.push(rows[0]?.tagName === 'P' && rows[0].textContent === text ? rows[0] : node('p', text, 'muted'));
    }
    if (rows.length !== ordered.length || ordered.some((item, index) => rows[index] !== item)) {
      const scrollTop = list.scrollTop;
      if (!rows.length) {
        const fragment = document.createDocumentFragment();
        for (const item of ordered) fragment.append(item);
        list.append(fragment);
      } else {
        const retained = new Set(ordered);
        for (const item of rows) if (!retained.has(item)) item.remove();
        let cursor = list.firstElementChild;
        for (const item of ordered) {
          if (cursor === item) cursor = cursor.nextElementSibling;
          else if (cursor?.nextElementSibling === item) { cursor.remove(); cursor = item.nextElementSibling; }
          else list.insertBefore(item, cursor);
        }
      }
      rows = ordered;
      list.scrollTop = scrollTop;
      if (focused) {
        const anchor = cards.get(focused) || cards.get(visible[Math.min(focusIndex, visible.length - 1)]?.id);
        if (tvMode) tvAim(anchor?.item || $('.selected', categories));
        else anchor?.item.focus({ preventScroll: true });
      }
    }
    markSelected(player?.live ? player.channel.id : null);
    showPreview(iptv && player?.live && !list.contains(document.activeElement) ? player.channel.id : cards.has(lastCard) ? lastCard : visible[0]?.id);
    if (firstList && visible.length) {
      firstList = false;
      const anchor = cards.get(previous?.focus)?.item;
      if (previous) list.scrollTop = previous.scroll;
      if (anchor) { if (tvMode) tvAim(anchor); else anchor.focus({ preventScroll: true }); tvRoutePending = false; }
      else if (tvMode && !player && (document.activeElement === refresh || document.activeElement === document.body ||
          document.activeElement === $('nav a[href="#live"]') || tvRoutePending)) tvAim(cards.get(visible[0].id).item);
    }
  }
  group.addEventListener('change', () => { lastCard = undefined; drawChannels(); });
  async function loadChannels(force = false, initial) {
    clearTimeout(retryTimer);
    const request = ++loadingVersion, sourcesAtEntry = JSON.stringify(config.liveSources);
    const valid = () => stamp === routeVersion && location.hash.startsWith('#live') && request === loadingVersion && sourcesAtEntry === JSON.stringify(config.liveSources);
    if (directorySources && directorySources !== sourcesAtEntry) {
      channels = []; numbers.clear(); byId.clear(); cards.clear(); rows = []; group.replaceChildren(); list.replaceChildren();
      lastCard = undefined; showPreview();
    }
    directorySources = sourcesAtEntry;
    if (refresh.disabled !== force) refresh.disabled = force;
    if (force || !channels.length) feedback.replaceChildren(node('p', force ? '正在探测下一批可播放频道…' : '正在读取频道目录…', 'muted'));
    try {
      const draw = result => {
      const buckets = [[], [], []];
      for (const item of result.channels || []) if (item.streams?.length) buckets[rank(item)].push(item);
      channels = managed ? (result.channels || []).filter(item => item.streams?.length) : buckets.flat();
      feedback.replaceChildren(); byId.clear();
      if (managed) numbers.clear();
      for (const channel of channels) {
        byId.set(channel.id, channel);
        if (!numbers.has(channel.id)) numbers.set(channel.id, managed && channel.number || numbers.size + 1);
      }
      const active = player?.live ? player : null, updated = active && byId.get(active.channel.id);
      if (updated) {
        if (active.liveStreamId && updated.streams.every(stream => stream.id)) {
          const index = updated.streams.findIndex(stream => stream.id === active.liveStreamId);
          const tried = active.flow.seenIds || new Set([...active.flow.tried].map(line => active.channel.streams[line]?.id));
          active.flow.tried = new Set(updated.streams.flatMap((s, i) => tried.has(s.id) ? [i] : []));
          active.channel = updated;
          active.line = index;
          active.staleLiveLines = new Set(index === -1 ? [-1] : []);
          renderLiveLines(active);
        } else {
        active.staleLiveLines ||= new Set();
        active.channel.streams.forEach((stream, index) => {
          const same = updated.streams[index]?.url === stream.url;
          if (same) {
            stream.status = updated.streams[index].status; stream.quality = updated.streams[index].quality; stream.playbackUrl = updated.streams[index].playbackUrl; active.staleLiveLines.delete(index);
            const status = $(`#live-lines button[data-line="${index}"] .line-status`);
            if (status) {
              const label = liveQualityLabel(stream) || '可用', title = liveQualityDescription(stream);
              if (status.textContent !== label) status.textContent = label;
              if (status.title !== title) status.title = title;
            }
          }
          else active.staleLiveLines.add(index);
          if (!same || stream.status !== 'ok') $(`#live-lines button[data-line="${index}"]`)?.remove();
        });
        active.channel.preferredLine = updated.preferredLine;
        }
      }
      const failures = failuresList(result.failedSources, '直播源', channels.length);
      if (failures) { failures.open = result.failedSources.some(source => source.stale); feedback.append(failures); }
      const pending = Number.isFinite(result.checkedStreams) && Number.isFinite(result.totalStreams) && result.checkedStreams < result.totalStreams;
      if (iptv && channels.length) feedback.append(node('p',
        `${channels.length} 个频道 · ${buckets[0].length ? '已验证 ' + buckets[0].length + ' 台' : '选台即可检测'}${pending || result.probing ? ' · 后台检测中' : ''}`, 'resource-progress muted'));
      else if (result.probing || pending) feedback.append(node('p', `${channels.length ? `已显示 ${channels.length} 个频道，可播放 ${buckets[0].length} 个 · ` : ''}${result.probing ? '后台正在探测' : '等待下一批探测'}${Number.isFinite(result.totalStreams) ? ` · 已检查 ${result.checkedStreams || 0}/${result.totalStreams} 条线路` : ''}…`, 'resource-progress muted'));
      if (!channels.length && !result.probing && !pending) feedback.append(managed ?
        empty('IPTV 频道暂不可用', '请检查 IPTV 频道管理服务，稍后将自动重试。') :
        empty('暂无已验证可播放频道', '可继续刷新，探测下一批线路；也可以在资源设置中添加 M3U 直播源。', button('添加直播源', () => goto('settings'), 'button primary')));
      const names = new Set(channels.flatMap(channel => channel.groups?.length ? channel.groups : [channel.group]).filter(Boolean));
      if (iptv) {
        const next = [...new Set(['', '收藏', '最近', ...names])];
        if (next.length !== categoryChoices.length || next.some((name, i) => categoryChoices[i] !== name)) {
          const focusedGroup = categories.contains(document.activeElement) ? document.activeElement.dataset.category : null;
          categoryChoices.splice(0, categoryChoices.length, ...next);
          if (channels.length && !next.includes(liveCategory)) liveCategory = '';
          categories.replaceChildren(); categoryChoices.forEach(makeCategory); updateCategories();
          if (focusedGroup !== null) tvAim([...categories.children].find(tab => tab.dataset.category === focusedGroup) || $('.selected', categories));
        }
      } else if (group.options.length !== names.size + 1 || [...group.options].slice(1).some(option => !names.has(option.value))) {
        const selected = firstList && previous ? previous.group : group.value; group.replaceChildren(); const all = node('option', '全部频道'); all.value = ''; group.append(all);
        for (const name of names) { const option = node('option', name); option.value = name; group.append(option); }
        group.value = [...group.options].some(option => option.value === selected) ? selected : '';
      }
      drawChannels();
      if (!restoredChannel && !force && !player) {
        let lastId = params.get('id');
        if (tvMode && !managed && !lastId && !params.has('category') && !previous?.focus) {
          try { lastId = localStorage.getItem('vipvideo-live-channel'); } catch {}
        }
        const channel = lastId && byId.get(lastId);
        if (iptv && channel && preferredLiveLine(channel) < 0 && !probingId && initial !== result) {
          restoredChannel = true;
          void probeChannel(channel.id);
        }
        if (channel && preferredLiveLine(channel) >= 0) {
          const savedLine = params.has('streamId') ? channel.streams.findIndex(s => s.id === params.get('streamId')) : Number(params.get('line'));
          restoredChannel = true;
          const best = preferredLiveLine(channel);
          const restore = params.has('line') && channel.streams[savedLine]?.status === 'ok' && !channel.streams[best]?.stationFeed && !channel.streams[best]?.programFeed;
          void startLiveChannel(channel, restore ? savedLine : best, stamp);
        }
      }
      if (content.getAttribute('aria-busy') !== 'false') content.setAttribute('aria-busy', 'false');
      };
      if (!force && !initial && !channels.length) {
        const cached = loadLiveDirectory(sourcesAtEntry);
        if (cached) draw(cached);
      }
      let result = initial || await api(force ? '/api/live/probe?catalog=1' : '/api/live?catalog=1', force ? { method: 'POST', body: {}, timeoutMs: 150000 } : {});
      let updates = 0;
      while (valid()) {
        if (!result.channels?.length && result.failedSources?.length && channels.length) throw Error('直播源暂时无法访问');
        draw(result);
        if (refresh.disabled) refresh.disabled = false;
        if (channels.length) saveLiveDirectory(sourcesAtEntry, result);
        const pending = Number.isFinite(result.checkedStreams) && Number.isFinite(result.totalStreams) && result.checkedStreams < result.totalStreams;
        let delay = 30000;
        if (managed && (result.probing || pending)) delay = ++updates <= 2 ? 2000 : 15000;
        else if (result.backgroundMode !== 'low' && (result.probing || pending)) delay = ++updates <= 3 ? 1000 : 3000;
        else updates = 0;
        await new Promise(resolve => setTimeout(resolve, delay));
        if (!valid()) return;
        result = await api('/api/live?catalog=1');
      }
    } catch (error) {
      if (valid()) {
        const retry = button('重试', () => void loadChannels(), 'button small');
        feedback.replaceChildren(channels.length ? node('p', '频道更新失败，已保留上次列表，稍后自动重试。', 'muted') : empty('频道暂时不可用', error.message), retry);
        retryTimer = setTimeout(() => { if (valid()) void loadChannels(); }, 30000);
      }
    }
    finally { if (stamp === routeVersion && request === loadingVersion) refresh.disabled = false; }
  }
  reloadLiveList = () => void loadChannels();
  reloadLiveList();
}

function createLiveRemote({ stamp, host, getChannels, visibleChannels, numbers, categoryChoices, getCategory, selectCategory, retry, remember,
    getCard, getLastCard, playCard, markSelected, iptv, toggleFavorite, favorites, rememberWatched }) {
  let menu, toast, hideTimer, messageTimer, numberTimer, digits = '';
  const frame = () => player?.liveFrame;
  const liveAnchor = () => $('nav a[href="#live"]');
  if (tvMode) host.addEventListener('fullscreenchange', event => {
    if (document.fullscreenElement || stamp !== routeVersion || !event.target.matches('.live-frame')) return;
    clear();
    if (!focusList(player?.channel.id)) tvAim($('.live-category-tabs .selected'));
  });
  function focusList(id = getLastCard()) {
    const card = getCard(id) || getCard(player?.channel.id) || $('.channel-list .channel-card');
    if (!card) return false;
    tvAim(card);
    return true;
  }
  function moveInList(key, target, repeating) {
    const down = key === 'ArrowDown', up = key === 'ArrowUp', left = key === 'ArrowLeft';
    const active = player?.video || frame();
    const category = $('.live-category-tabs .selected');
    const refresh = $('.live-page .browse-controls button');
    if (iptv && !document.fullscreenElement) {
      if (target.closest('.iptv-groups')) {
        if (left) tvAim(liveAnchor());
        else if (up || down) tvAim(up ? target.previousElementSibling || refresh : target.nextElementSibling);
        else target.click();
        return true;
      }
      if (target === refresh) {
        if (left || down) tvAim(category);
        else tvAim($('#logout'));
        return true;
      }
      if (left && active && (target === active || target === frame())) { focusList(player.channel.id); return true; }
    }
    if (target.matches('.channel-card')) {
      if (iptv && repeating && (down || up)) {
        let next = target;
        for (let i = 0; i < 6; i++) next = (down ? next.nextElementSibling : next.previousElementSibling) || next;
        tvAim(next);
      }
      else if (left) tvAim(iptv ? category : liveAnchor());
      else if (up) tvAim(target.previousElementSibling || $('.live-category-tabs .selected'));
      else if (down) tvAim(target.nextElementSibling);
      else if (active && (!iptv || player.channel.id === target.dataset.channel && !player.failed)) tvAim(active);
      else playCard(target.dataset.channel, false);
      return true;
    }
    const group = $('.channel-panel select');
    if (target.closest('.live-category-tabs')) {
      if (up) tvAim(group);
      else if (down) { if (!focusList()) tvAim(group); }
      else if (left) tvAim(target.previousElementSibling || liveAnchor());
      else tvAim(target.nextElementSibling || active);
    } else if (target === group) {
      if (up) tvAim(refresh);
      else if (down) tvAim(category);
      else tvAim(left ? liveAnchor() : active || category);
    } else if (target === refresh) {
      tvAim(left ? liveAnchor() : up ? $('#logout') : group);
    } else if (target.closest('#live-lines')) {
      const items = tvControls($('#live-lines'));
      if (up) tvAim(active);
      else if (left && items[0] === target) focusList();
      else if (!down) tvAim(items[items.indexOf(target) + (left ? -1 : 1)]);
    } else return false;
    return true;
  }
  const focusPicture = () => (player?.video || frame())?.focus({ preventScroll: true });
  function close(focus = true) {
    clearTimeout(hideTimer);
    if (!menu) return false;
    menu.remove(); menu = undefined;
    if (focus) focusPicture();
    return true;
  }
  function armMenu() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => close(), 8000);
  }
  // The Android app suppresses repeated OK keydowns but preserves keyup.
  // Use that release for the short press so a hold never starts playback.
  let hold;
  function cancelHold() {
    if (!hold) return;
    clearTimeout(hold.timer);
    window.removeEventListener('keyup', hold.end, true);
    window.removeEventListener('blur', cancelHold);
    hold = undefined;
  }
  function pressChannel(key, target, id, shortPress) {
    cancelHold();
    const end = event => {
      if (event.key !== key) return;
      event.preventDefault(); event.stopPropagation();
      const start = !hold.handled && stamp === routeVersion && document.activeElement === target;
      cancelHold();
      if (start) shortPress();
    };
    const timer = setTimeout(() => {
      if (stamp !== routeVersion || document.activeElement !== target) return cancelHold();
      hold.handled = true;
      toggleFavorite(id);
      if (menu?.dataset.kind === 'channels') open('channels', id);
    }, 650);
    hold = { end, timer, handled: false };
    window.addEventListener('keyup', end, true);
    window.addEventListener('blur', cancelHold);
  }
  function clear() {
    cancelHold();
    clearTimeout(numberTimer); clearTimeout(messageTimer);
    digits = ''; toast?.remove(); close(false);
  }
  function message(text, duration = 2500) {
    clearTimeout(messageTimer); toast?.remove();
    toast = node('div', text, 'live-toast'); toast.setAttribute('role', 'status');
    (frame() || host).append(toast);
    messageTimer = setTimeout(() => toast.remove(), duration);
  }
  function tune(id) {
    playCard(id, false);
  }
  function open(kind, focusId) {
    if (!frame()) return;
    close(false);
    const current = player;
    const titles = { categories: '频道分类', channels: getCategory() || '全部频道', lines: '播放线路' };
    menu = node('div', undefined, 'live-menu'); menu.dataset.kind = kind;
    menu.setAttribute('role', 'group'); menu.setAttribute('aria-label', titles[kind]);
    const heading = node('div', undefined, 'live-menu-heading');
    heading.append(node('strong', titles[kind]), button('关闭', () => close(), 'button small'));
    const list = node('div', undefined, 'live-menu-list');
    const add = (label, action, selected) => {
      const item = button(label, () => { close(); action(); }, 'button');
      if (selected) { item.classList.add('selected'); item.setAttribute('aria-current', 'true'); }
      list.append(item);
    };
    if (kind === 'categories') {
      for (const value of categoryChoices) {
        add(value || '全部频道', () => { selectCategory(value); open('channels'); }, getCategory() === value);
      }
    } else if (kind === 'channels') {
      const choices = visibleChannels();
      const selected = Math.max(0, choices.findIndex(item => item.id === (focusId || current.channel.id)));
      const first = iptv ? Math.max(0, Math.min(choices.length - 17, selected - 8)) : 0;
      for (const channel of (iptv ? choices.slice(first, first + 17) : choices)) {
        const label = numbers.get(channel.id) + '　' + channel.name;
        const quality = iptv && getCard(channel.id)?.querySelector('.channel-badge')?.textContent;
        add(iptv ? label + (favorites.has(channel.id) ? ' ★' : '') + (quality ? ' · ' + quality : '') : label,
          () => tune(channel.id), current.channel.id === channel.id);
        list.lastElementChild.dataset.channel = channel.id;
      }
      if (!list.childElementCount) add('暂无频道，选择其他分类', () => open('categories'));
    } else {
      availableLiveLines(current).forEach(({ stream, index }) => {
        add([liveLineName(stream, index), liveQualityLabel(stream), stream.metrics?.unstable ? '波动' : ''].filter(Boolean).join(' · '),
          () => switchLiveLine(current, stream), index === current.line);
      });
      add('重新检测本台', () => void retry(current.channel.id));
      if (current.video) {
        add(document.fullscreenElement ? '退出全屏' : '全屏', () => current.liveFull.click());
        add(playbackPaused(current) ? '播放' : '暂停', () => current.livePlay.click());
        add('播放控制栏', () => { current.showFilmControls(true); tvAim(current.livePlay); });
      }
    }
    menu.append(heading, list, node('small', iptv && kind === 'channels' ? '长按方向键翻页　长按确定收藏' : '↑ ↓ 选择　确定 切换　返回 关闭'));
    menu.addEventListener('pointermove', armMenu);
    menu.addEventListener('focusin', armMenu);
    frame().append(menu);
    const target = focusId && [...list.children].find(item => item.dataset.channel === focusId);
    tvAim(target || $('.selected', list) || $('button', list));
    armMenu();
  }
  function confirmNumber() {
    const channel = getChannels().find(item => numbers.get(item.id) === Number(digits));
    clear();
    if (!channel) return message('没有这个频道号');
    if (!visibleChannels().includes(channel)) selectCategory('');
    tune(channel.id);
  }
  function back() {
    cancelHold();
    if (digits) { clear(); return true; }
    if (close()) return true;
    if (tvMode && document.fullscreenElement?.matches('.live-frame') && !document.activeElement?.closest('.player-film-controls')) {
      void document.exitFullscreen().catch(error => message(error.message));
      return true;
    }
    if (tvMode && frame() && !document.fullscreenElement && [frame(), player.video].includes(document.activeElement)) {
      const card = getCard(player.channel.id) || $('.channel-card') || $('.live-category-tabs .selected');
      if (card) { tvAim(card); return true; }
    }
    if (iptv && document.activeElement?.closest('.iptv-groups') && focusList()) return true;
    return false;
  }
  function keydown(event) {
    const { key, target } = event;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.isComposing ||
        !(target instanceof Element) || target.matches('input,textarea') || target.isContentEditable) return false;
    const confirm = ['Enter', 'Select', ' '].includes(key);
    const consume = () => { event.preventDefault(); event.stopPropagation(); return true; };
    if (hold && !confirm) cancelHold();
    if (!menu && /^Arrow/.test(key) && target.closest('.live-page') && !document.fullscreenElement && moveInList(key, target, event.repeat)) return consume();
    if (target.matches('select')) return false;
    if (['Escape', 'BrowserBack', 'GoBack', 'Backspace'].includes(key) && back()) return consume();
    if (/^\d$/.test(key)) {
      if (!event.repeat) {
        close(); clearTimeout(numberTimer);
        digits = (digits + key).slice(-4); message('频道　' + digits);
        numberTimer = setTimeout(confirmNumber, 1300);
      }
      return consume();
    }
    if (digits && confirm) { confirmNumber(); return consume(); }
    if (iptv && confirm && (target.matches('.channel-card') || target.closest('.live-menu') && target.dataset.channel)) {
      if (!event.repeat) pressChannel(key, target, target.dataset.channel, () => target.click());
      return consume();
    }
    if (!menu && confirm && target.matches('.channel-card')) {
      if (!event.repeat) playCard(target.dataset.channel, true);
      return consume();
    }
    const picture = frame() && (target === player.video || target === frame() || target === document.body && document.fullscreenElement === frame());
    if (menu && (confirm || /^Arrow/.test(key))) {
      armMenu();
      if (confirm) {
        if (!event.repeat && menu.contains(target)) target.click();
      } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
        const mode = menu.dataset.kind;
        open(key === 'ArrowLeft' ? (mode === 'lines' ? 'channels' : 'categories') : (mode === 'categories' ? 'channels' : 'lines'));
      } else {
        const up = key === 'ArrowUp', list = $('.live-menu-list', menu);
        const next = target.parentElement === list && (up ? target.previousElementSibling : target.nextElementSibling);
        if (iptv && menu.dataset.kind === 'channels' && target.dataset.channel && (!next || event.repeat)) {
          const choices = visibleChannels();
          const index = choices.findIndex(channel => channel.id === target.dataset.channel);
          const offset = (up ? -1 : 1) * (event.repeat ? Math.min(6, choices.length - 1) : 1);
          if (choices.length) open('channels', choices[(index + offset + choices.length) % choices.length].id);
          return consume();
        }
        tvAim(next || (up ? list.lastElementChild : $('button', list)));
      }
      return consume();
    }
    if (picture && confirm && (player.liveWatch?.needsGesture || player.failed)) {
      // Call play() in the actual remote event. Fetching the URL again would lose activation.
      if (!event.repeat) {
        if (player.failed) playCard(player.channel.id, false);
        else attemptPlay(player, player.mediaVersion);
      }
      return consume();
    }
    if (picture && (confirm || key === 'ArrowLeft' || key === 'ArrowRight')) {
      if (!event.repeat) open(confirm ? 'channels' : key === 'ArrowLeft' ? 'categories' : 'lines');
      return consume();
    }
    if (key === 'ChannelUp' || key === 'ChannelDown' || picture && (key === 'ArrowUp' || key === 'ArrowDown')) {
      if (!event.repeat) {
        clear();
        const choices = visibleChannels().filter(item => item.streams.some(stream => stream.status === 'ok' || iptv && stream.status === 'unknown'));
        const index = choices.findIndex(item => item.id === player?.channel?.id);
        const step = key === 'ChannelUp' || key === 'ArrowDown' ? 1 : -1;
        if (choices.length) tune(choices[index < 0 ? 0 : (index + step + choices.length) % choices.length].id);
        else message('当前分类暂无可用频道');
      }
      return consume();
    }
    return false;
  }
  return { open, message, back, keydown, clear, retry, focusList, remember, getCard, markSelected, rememberWatched };
}

function liveQuality(stream) {
  const quality = stream?.quality;
  return stream?.status === 'ok' && ['manifest', 'bitstream'].includes(quality?.source) && Number.isInteger(quality.width) && Number.isInteger(quality.height) && quality.width > 0 && quality.height > 0 && quality.width <= 16384 && quality.height <= 16384 ? quality : null;
}

function liveQualityLabel(stream) {
  const quality = liveQuality(stream); return quality ? `${quality.source === 'manifest' ? '清单' : '码流'}${quality.height}p` : '';
}

function liveQualityDescription(stream) {
  const quality = liveQuality(stream); return quality ? `${quality.width} × ${quality.height}，${quality.source === 'manifest' ? '来自已验证播放清单' : '来自已验证视频码流'}。` : '线路已通过可用性检查，分辨率尚未核实。';
}

function hlsInitialLevel(levels, quality) {
  const matches = levels.map((level, index) => ({ level, index })).filter(({ level }) => level.width === quality.width && level.height === quality.height);
  if (quality.source === 'manifest') return matches[0]?.index ?? -1;
  const mediaSource = window.MediaSource || window.ManagedMediaSource;
  const compatible = matches.filter(({ level }) => {
    const declared = String(level.videoCodec || '').trim();
    const codecs = declared ? [declared] : String(level.attrs?.CODECS || '').split(',').map(codec => codec.trim());
    const avc = codecs.filter(codec => /^avc[13]\.[0-9a-f]{6}$/i.test(codec));
    return avc.length === 1 && mediaSource?.isTypeSupported?.(`video/mp4; codecs="${avc[0]}"`) === true;
  });
  return compatible.length === 1 ? compatible[0].index : -1;
}

function preferredLiveLine(channel, tried = new Set(), pool) {
  const allowed = index => Number.isInteger(index) && channel.streams[index]?.status === 'ok' && !tried.has(index);
  // The broadcaster's Internet feed sometimes runs a promo reel instead of
  // the satellite programme. Never cross between them during automatic recovery.
  const programs = channel.streams.map((stream, index) => ({ stream, index }))
    .filter(({ stream, index }) => stream.programFeed && allowed(index));
  if (pool !== 'station' && programs.length) {
    const cost = ({ stream }) => (stream.penalized ? 4 : 0) + (stream.metrics?.unstable ? 2 : 0);
    return programs.sort((a, b) => cost(a) - cost(b) || (liveQuality(b.stream)?.height || 0) - (liveQuality(a.stream)?.height || 0)
      || Number(b.index === channel.preferredLine) - Number(a.index === channel.preferredLine))[0].index;
  }
  if (pool === 'program' || (!pool && channel.streams.some(stream => stream.programFeed))) return -1;
  const feeds = channel.streams.map((stream, index) => ({ stream, index }))
    .filter(({ stream, index }) => stream.stationFeed && allowed(index));
  if (feeds.length) {
    const cost = ({ stream, index }) => (stream.penalized ? 4 : 0) + (stream.metrics?.unstable ? 2 : 0) + (index === channel.preferredLine ? 0 : 1);
    return feeds.sort((a, b) => cost(a) - cost(b))[0].index;
  }
  if (pool === 'station') return -1;
  if (tvMode) {
    const last = liveTvLines.get(channel.id);
    if (last && last.expires > Date.now()) {
      const index = channel.streams.findIndex(stream => stream.id === last.id);
      if (allowed(index) && !channel.streams[index].metrics?.unstable) return index;
    }
    if (legacyTvWebView) {
      const stableHD = index => allowed(index) && !channel.streams[index].metrics?.unstable && liveQuality(channel.streams[index])?.height === 720;
      if (!stableHD(channel.preferredLine)) {
        const index = channel.streams.findIndex((_, i) => stableHD(i));
        if (index >= 0) return index;
      }
    }
  }
  if (allowed(channel.preferredLine)) return channel.preferredLine;
  const choices = channel.streams.map((stream, index) => ({ index, quality: liveQuality(stream) })).filter(value => allowed(value.index));
  const penalty = item => channel.streams[item.index].metrics?.unstable ? 1 : 0;
  choices.sort((first, second) => penalty(first) - penalty(second) || (second.quality?.width * second.quality?.height || 0) - (first.quality?.width * first.quality?.height || 0) || (second.quality?.bandwidth || 0) - (first.quality?.bandwidth || 0));
  return choices[0]?.index ?? -1;
}

function reportLive(current, status) {
  if (player !== current || !current.channel.streams[current.line] || (current.transcoded && !current.stationFeed) || current.staleLiveLines?.has(current.line) || current.liveReported === status) return;
  current.liveReported = status;
  if (tvMode && current.liveStreamId) {
    if (status === 'ok') liveTvLines.set(current.channel.id, { id: current.liveStreamId, expires: Date.now() + 30 * 60 * 1000 });
    else if (liveTvLines.get(current.channel.id)?.id === current.liveStreamId) liveTvLines.delete(current.channel.id);
  }
  if (status === 'ok' && tvMode && !current.managed) {
    try { localStorage.setItem('vipvideo-live-channel', current.channel.id); } catch {}
  }
  if (status !== 'stall') current.channel.streams[current.line].status = status;
  const item = liveRemote?.getCard(current.channel.id);
  if (item) {
    const stream = current.channel.streams[preferredLiveLine(current.channel, current.staleLiveLines || new Set())], badge = $('.channel-badge', item);
    if (badge) {
      const label = stream ? liveQualityLabel(stream) || '可播放' : '重试';
      const title = stream ? liveQualityDescription(stream) : '选择后优先检测本台';
      if (badge.textContent !== label) badge.textContent = label;
      if (badge.title !== title) badge.title = title;
    }
  }
  if (status === 'error') {
    $(`#live-lines button[data-line="${current.line}"]`)?.remove();
  }
  void api('/api/live/report', { method: 'POST', body: { id: current.channel.id, line: current.line, streamId: current.liveStreamId, status } }).catch(error => console.warn('直播线路结果未同步', error.message));
}

function availableLiveLines(current) {
  return current.channel.streams.map((stream, index) => ({ stream, index }))
    .filter(({ stream, index }) => stream.status === 'ok' && !current.staleLiveLines?.has(index));
}

function switchLiveLine(current, selected) {
  if (current !== player) return;
  const index = current.channel.streams.findIndex(stream => selected.id ? stream.id === selected.id : stream.url === selected.url);
  if (index < 0 || current.staleLiveLines?.has(index)) return liveRemote.message('线路已更新，请重新选择');
  void startLiveChannel(current.channel, index, current.stamp);
}

function liveLineName(stream, index) {
  if (stream.programFeed) return '卫视节目 ' + (index + 1);
  if (stream.stationFeed) return '网络备用 ' + (index + 1) + '（可能播放集锦）';
  return stream.name || '线路 ' + (index + 1);
}

function renderLiveLines(current) {
  const { channel, line } = current;
  const choices = $('#live-lines'), available = availableLiveLines(current);
  const signature = JSON.stringify([line, ...available.map(({ index, stream }) => [index, stream.id, liveLineName(stream, index), liveQualityLabel(stream)])]);
  if (!choices || signature === current.linesSignature) return;
  current.linesSignature = signature;
  const focused = choices.contains(document.activeElement) ? document.activeElement.dataset.line : null;
  choices.replaceChildren(node('span', '频道线路', 'meta'));
  available.forEach(({ stream, index }) => {
    const name = liveLineName(stream, index);
    const item = button(name, () => switchLiveLine(current, stream), `button${index === line ? ' selected' : ''}`);
    item.setAttribute('aria-label', name); item.dataset.line = index; const status = node('span', liveQualityLabel(stream) || '可用', 'line-status'); status.title = liveQualityDescription(stream); item.append(status);
    item.disabled = index === line; item.setAttribute('aria-pressed', String(index === line)); choices.append(item);
  });
  choices.append(button('重新检测本台', () => void liveRemote.retry(channel.id), 'button small'));
  if (focused !== null) ([...choices.children].find(item => !item.disabled && item.dataset.line === focused && item.matches('button')) || choices.lastElementChild).focus({ preventScroll: true });
}

async function enterLiveFullscreen(frame) {
  if (document.fullscreenElement || !frame?.requestFullscreen) return;
  try { await frame.requestFullscreen(); }
  catch (error) {
    if (frame.isConnected && !document.fullscreenElement) liveRemote?.message('未能进入全屏，可在播放菜单重试');
  }
}

async function startLiveChannel(channel, line, stamp, flow = { tried: new Set() }, fullscreen = false) {
  const host = $('#player-host');
  if (stamp !== routeVersion || !host) return;
  const selected = channel.streams[line]; if (!selected || selected.status !== 'ok') return notify('这个频道暂时没有已验证可播放线路。', true);
  // Removing or reparenting the fullscreen element exits fullscreen, even for one tick.
  const frame = $('.live-frame', host) || node('div', undefined, 'player-frame live-frame');
  const audio = player?.live && player.video ? { muted: player.video.muted, volume: player.video.volume } : player?.liveAudio;
  const request = ++playVersion; void stopPlayer(false);
  const current = { live: true, liveFrame: frame, liveStreamId: selected.id, liveAudio: audio, catalog: false, channel, line, flow, request, stamp, started: false, position: 0, mode: 'direct', detail: { title: channel.name, source: 'live', id: channel.id }, url: selected.url, type: selected.type };
  flow.tried.add(line);
  flow.seenIds ||= new Set();
  flow.seenIds.add(selected.id || selected.url || line);
  current.stationFeed = selected.stationFeed === true;
  current.programFeed = selected.programFeed === true;
  current.managed = managedIptv();
  player = current;
  if (!frame.isConnected) host.replaceChildren(frame);
  else for (const child of [...host.children]) if (child !== frame) child.remove();
  frame.replaceChildren(node('div', `正在连接 ${channel.name}…`, 'player-surface loading'));
  frame.classList.remove('player-controls-idle'); frame.tabIndex = -1;
  if (tvMode) tvAim(frame);
  // Keep the remote's activation for fullscreen, before the playback API round trip.
  if (fullscreen) void enterLiveFullscreen(frame);
  renderLiveLines(current);
  liveRemote.markSelected(channel.id);
  const query = new URLSearchParams(location.hash.split('?')[1] || ''); query.set('id', channel.id); query.set('line', line);
  if (selected.id) query.set('streamId', selected.id); else query.delete('streamId');
  history.replaceState(null, '', `#live?${query}`);
  try {
    const params = new URLSearchParams({ id: channel.id, line });
    if (selected.id) params.set('streamId', selected.id);
    current.liveRequest = new AbortController();
    const playback = await api(`/api/live/playback?${params}`, { signal: current.liveRequest.signal, timeoutMs: 12000 });
    if (stamp !== routeVersion || request !== playVersion || player !== current) return;
    const pendingMenu = frame.querySelector('.live-menu')?.dataset.kind;
    Object.assign(current, playback, { started: true });
    // Older TV clients often cannot fetch cross-origin playlists or their segments directly.
    if (current.managed) {
      if (!playback.proxyUrl?.startsWith('/api/live/media?')) throw new Error('IPTV 转发地址不可用');
      current.usedProxy = true;
    } else if ((current.programFeed || current.stationFeed || tvMode && legacyTvWebView) && playback.type === 'hls' && playback.proxyUrl) current.usedProxy = true;
    if (current.stationFeed && playback.type === 'hls' && tvMode && legacyTvWebView) {
      // This feed carries 1080p HEVC. Old Android WebViews cannot append
      // HEVC over MSE even on TVs with a hardware HEVC decoder.
      current.requiresCompatibility = true;
      current.transcodeQuality = 720;
    }
    mountPlayer(current, audio);
    if (pendingMenu) liveRemote.open(pendingMenu);
    else if (tvMode && (document.activeElement === frame || document.fullscreenElement === frame)) {
      tvAim(current.video); liveRemote.message(channel.name);
    }
  } catch (error) {
    if (stamp !== routeVersion || request !== playVersion || player !== current) return;
    current.note = node('p', error.message, 'player-note error-message'); frame.replaceChildren(current.note);
    if (['hls', 'mp4'].includes(current.type)) host.append(button('兼容播放', () => void startCompatibility(current)));
    void recoverLive(current);
  }
}

async function recoverLive(current) {
  if (player !== current || current.recovering || current.failed || current.stamp !== routeVersion || current.request !== playVersion) return;
  current.recovering = true;
  if (current.proxyUrl && !current.managed && !current.programFeed && !current.stationFeed && !current.playlistSwitched && !current.transcoded && !current.liveAlternateTried && current.video && current.liveReported !== 'stall') {
    current.liveAlternateTried = true;
    current.usedProxy = !current.usedProxy; current.recovering = false;
    if (current.proxyButton) {
      current.proxyButton.textContent = current.usedProxy ? '切回直连' : '兼容转发';
      current.proxyButton.classList.toggle('selected', current.usedProxy);
    }
    loadMedia(current, current.usedProxy ? '直连失败，正在尝试兼容转发…' : '转发失败，正在尝试直连…'); return;
  }
  reportLive(current, 'error');
  const pool = current.programFeed ? 'program' : current.stationFeed ? 'station' : undefined;
  const next = preferredLiveLine(current.channel, new Set([...current.flow.tried, ...(current.staleLiveLines || [])]), pool);
  if ((current.flow.seenIds || current.flow.tried).size < 3 && next >= 0) { await startLiveChannel(current.channel, next, current.stamp, current.flow); return; }
  if (!current.playlistSwitched && !current.transcoded && !current.requiresCompatibility && !current.flow.transcodeTried && ['hls', 'mp4'].includes(current.type)) { current.recovering = false; await startCompatibility(current, 0, true); return; }
  current.failed = true; current.recovering = false;
  current.note.textContent = '当前频道暂时无法播放。请切换线路或选择其他频道。'; current.note.className = 'player-note error-message';
  showLiveFailure(current, '当前频道暂时无法播放');
}

function livePlayPrompt(current, text) {
  if (!tvMode || !current.liveFrame || player !== current) return;
  current.livePrompt?.remove();
  current.livePrompt = undefined;
  if (!text) return;
  const prompt = node('div', text, 'live-play-prompt');
  prompt.setAttribute('role', 'status');
  current.liveFrame.append(prompt);
  current.livePrompt = prompt;
}

function showLiveFailure(current, reason) {
  livePlayPrompt(current, reason + '。按确定重试，按右键切换线路');
}

function canUseNativeLive(current) {
  return current.live && tvMode && legacyTvWebView && current.type === 'hls' &&
    (current.usedProxy || current.transcoded) && current.video?.canPlayType('application/vnd.apple.mpegurl');
}

function formatTime(seconds) {
  const value = Math.floor(Number(seconds) || 0);
  const hours = Math.floor(value / 3600);
  return `${hours ? `${hours}:` : ''}${String(Math.floor(value / 60) % 60).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
}

function fileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '大小未知';
  return bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(1)} GiB` : bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MiB` : `${Math.round(bytes / 1024)} KiB`;
}

function queueQuarkProgress(current, ended = false, keepalive = false, completed = false) {
  if (!current.quarkAsset || current.started === false || current.quarkPlaybackStatus !== 'playing' || current.transcodeLoading || current.transcoded && !current.transcodeReady) return Promise.resolve();
  const duration = playDuration(current);
  const position = ended && completed && duration > 0 ? duration : playPosition(current);
  if (!Number.isFinite(position) || position < 0 || duration <= 0 || duration > 86400 || position > duration + 2) return Promise.resolve();
  const body = progressWrite({ assetId: current.quarkAsset, position, duration, ended });
  const save = () => api('/api/quark/progress', { method: 'POST', body, keepalive });
  const saved = keepalive ? save() : quarkProgressQueue.catch(error => console.warn('等待网盘进度时失败', error.message)).then(save);
  if (!keepalive) quarkProgressQueue = saved;
  return saved.catch(error => { if (!current.quarkSaveFailed) { current.quarkSaveFailed = true; notify(`夸克观看状态未同步：${error.message}`, true); } });
}

function setQuarkPlaybackStatus(current, status) {
  if (player !== current || !(current.quarkAsset || current.quarkOnly) || current.quarkPlaybackStatus === status) return;
  current.quarkPlaybackStatus = status; current.refreshQuarkPlayback?.();
}

function quarkPlaybackMessage(current) {
  if (current.quarkPlaybackStatus === 'error') return current.note?.className.includes('error-message') && current.note.textContent || `夸克播放未成功，可重试夸克播放或${current.quarkOnly ? '返回夸克资源' : '返回原线路'}。`;
  return current.quarkPlaybackStatus === 'playing' ? '正在夸克播放。转存保留源文件画质。' : '正在准备夸克播放，请稍候…';
}

function hasVideoFrame(video) {
  const frames = video.getVideoPlaybackQuality?.().totalVideoFrames ?? video.webkitDecodedFrameCount;
  return video.videoWidth > 0 && video.videoHeight > 0 && (frames === undefined || frames > 0);
}

function subtitleCues(text, type) {
  if (typeof text !== 'string' || new TextEncoder().encode(text).length > 2 * 1024 * 1024) throw new Error('字幕文件不能超过 2 MiB。');
  const lines = text.replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n'), cues = [];
  const seconds = value => {
    const match = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(value.trim());
    return match && Number(match[2]) < 60 && Number(match[3]) < 60 ? Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4].padEnd(3, '0')) / 1000 : NaN;
  };
  const add = (start, end, value) => {
    const plain = value.replace(/<[^>]*>/g, '').trim();
    if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start && end <= 86400 && plain) cues.push({ start, end, text: plain });
    if (cues.length > 50000) throw new Error('字幕条目过多。');
  };
  if (type === 'ass') {
    let events = false, fields = [];
    for (const line of lines) {
      if (/^\[/.test(line)) { events = /^\[Events\]\s*$/i.test(line); continue; }
      if (!events) continue;
      if (/^Format:/i.test(line)) fields = line.slice(line.indexOf(':') + 1).split(',').map(field => field.trim().toLowerCase());
      else if (/^Dialogue:/i.test(line) && fields.at(-1) === 'text' && fields.includes('start') && fields.includes('end')) {
        const parts = line.slice(line.indexOf(':') + 1).split(','), value = parts.slice(fields.length - 1).join(',');
        add(seconds(parts[fields.indexOf('start')] || ''), seconds(parts[fields.indexOf('end')] || ''), value.replace(/\{[^}]*\}/g, '').replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' '));
      }
    }
  } else {
    for (let index = 0; index < lines.length; index++) {
      if (type === 'vtt' && /^(?:NOTE(?:\s|$)|STYLE\s*$|REGION\s*$)/.test(lines[index])) { while (++index < lines.length && lines[index].trim()) {} continue; }
      const timing = /^\s*(\S+)\s+-->\s+(\S+)/.exec(lines[index]);
      if (!timing) continue;
      const body = []; while (++index < lines.length && lines[index].trim()) body.push(lines[index]);
      add(seconds(timing[1]), seconds(timing[2]), body.join('\n'));
    }
  }
  if (!cues.length) throw new Error('没有读取到有效字幕，请选择 SRT、VTT 或 ASS 文件。');
  return cues;
}

function clearSubtitleTrack(current) {
  current.subtitleTrack?.remove(); delete current.subtitleTrack;
  if (current.subtitleBlob) URL.revokeObjectURL(current.subtitleBlob); delete current.subtitleBlob;
}

// Auto-selection requires Chinese dialogue even for unnamed or mislabeled tracks.
function hasChineseCues(cues) {
  let spoken = 0, chinese = 0;
  for (const { text } of cues) {
    if (!/[a-zA-Z\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(text)) continue;
    spoken++;
    if (text.split('\n').some(line => /[\u3400-\u9fff]/.test(line) && !/[\u3040-\u30ff\uac00-\ud7af]/.test(line))) chinese++;
  }
  return chinese > 0 && chinese * 4 >= spoken && (spoken < 3 || chinese > 1);
}

function applySubtitleTrack(current) {
  clearSubtitleTrack(current);
  const state = current.subtitleState, entry = state?.documents.get(state.selected);
  if (player !== current || !current.video || !entry || current.burnedBitmapSubtitle !== undefined) return;
  if (hls) hls.subtitleTrack = -1;
  const offset = current.transcoded ? current.startPosition || 0 : 0;
  const timestamp = value => { const ms = Math.round(value * 1000); return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`; };
  const rows = entry.cues.filter(cue => cue.end > offset).map(cue => `${timestamp(Math.max(0, cue.start - offset))} --> ${timestamp(cue.end - offset)}\n${cue.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}`);
  current.subtitleBlob = URL.createObjectURL(new Blob([`WEBVTT\n\n${rows.join('\n\n')}\n`], { type: 'text/vtt' }));
  const track = node('track'); track.kind = 'subtitles'; track.label = entry.name; track.srclang = 'und'; track.default = true; track.src = current.subtitleBlob;
  current.subtitleTrack = track; current.video.append(track); track.track.mode = 'showing';
  track.addEventListener('error', () => { if (player === current && current.subtitleTrack === track) current.subtitleStatus.textContent = '字幕暂时无法显示，视频可继续播放。'; });
}

function mountSubtitles(current, host, assetId = current.quarkAsset, transport) {
  if (current.subtitlePanel?.isConnected && current.subtitleState?.assetId === assetId) return;
  for (const request of current.subtitleRequests || []) request.abort();
  current.subtitlePanel?.remove(); clearSubtitleTrack(current);
  const saved = current.quarkState?.subtitle || current.subtitleState;
  const state = saved && saved.assetId === assetId ? saved : { assetId, items: [], selected: '', documents: new Map(), loaded: !assetId };
  state.candidates ??= [];
  state.bitmapTracks ??= [];
  state.textTracks ??= [];
  if (state.selected.startsWith('bitmap:') && current.bitmapSubtitle === undefined) state.selected = '';
  const providers = { assrt: 'ASSRT', subdl: 'SubDL', opensubtitles: 'OpenSubtitles', stremio: 'OpenSubtitles（公开）',
    fingerprint: '原片指纹', chinese: '中文字幕', subsense: 'SubSense' };
  const languages = { 'zh-Hans': '简体', 'zh-Hant': '繁体', zh: '中文' };
  current.subtitleState = state; if (current.quarkState && assetId) current.quarkState.subtitle = state;
  const panel = node(transport ? 'section' : 'details', undefined, 'player-subtitles'); current.subtitlePanel = panel;
  const choices = node('div', undefined, 'subtitle-choices'); choices.setAttribute('aria-label', '可选字幕');
  let toggle;
  if (transport) {
    panel.id = 'player-subtitle-menu'; panel.classList.add('player-subtitle-menu'); panel.setAttribute('aria-label', '字幕设置');
    panel.hidden = state.menuOpen !== true;
    current.alignSubtitleMenu = () => {
      if (!panel.hidden) panel.style.setProperty('--subtitle-menu-offset', `${toggle.getBoundingClientRect().left - transport.getBoundingClientRect().left}px`);
    };
    const setOpen = open => {
      panel.hidden = !open; state.menuOpen = open; toggle.setAttribute('aria-expanded', String(open));
      current.showFilmControls?.(true);
      if (open) {
        current.alignSubtitleMenu();
        const selected = choices.querySelector('[aria-pressed="true"]:not(:disabled)') || panel.querySelector('.subtitle-close');
        selected?.focus({ preventScroll: true });
        if (tvMode) selected?.scrollIntoView({ block: 'nearest' });
      } else toggle.focus({ preventScroll: true });
    };
    toggle = button('字幕', () => setOpen(panel.hidden));
    toggle.setAttribute('aria-label', '字幕'); toggle.setAttribute('aria-controls', panel.id);
    toggle.setAttribute('aria-expanded', String(!panel.hidden)); transport.append(toggle);
    const closeOnEscape = event => {
      if (event.key !== 'Escape' || panel.hidden) return;
      event.preventDefault(); event.stopPropagation(); setOpen(false);
    };
    toggle.addEventListener('keydown', closeOnEscape);
    panel.addEventListener('keydown', closeOnEscape);
    const heading = node('div', undefined, 'subtitle-heading');
    const close = button('×', () => setOpen(false), 'subtitle-close'); close.setAttribute('aria-label', '关闭字幕面板');
    heading.append(node('strong', '字幕'));
    if (tvMode) heading.append(node('span', '↑ ↓ 选择　确定应用　返回关闭', 'tv-player-hint'));
    heading.append(close); panel.append(heading);
  } else panel.append(node('summary', '字幕'));
  const actions = node('div', undefined, 'subtitle-actions');
  const input = node('input'); input.type = 'file'; input.accept = '.srt,.vtt,.ass'; input.hidden = true; input.setAttribute('aria-label', '添加字幕文件');
  const importFile = button('本机文件', () => input.click(), 'button small'); importFile.title = '添加 SRT、VTT 或 ASS 字幕文件';
  const bitmapSource = !current.video ? null : assetId ? { quarkAsset: assetId } : current.catalog && (current.originalType || current.type) === 'mp4' && current.detail.source
    ? { ...playbackSelection(current.detail, current.line, current.episode), id: String(current.detail.id) } : null;
  const searchLabel = assetId ? '内嵌字幕' : '图像字幕';
  const bitmapSearch = button('查找' + searchLabel, () => void loadEmbeddedTracks(), 'button small'); bitmapSearch.hidden = !bitmapSource;
  bitmapSearch.title = '内嵌文字字幕可直接显示，选中的图像字幕会刻录到画面';
  const hasDownloadedSubtitle = () => current.quarkState?.ready?.assetId === assetId && !!current.quarkState?.ready?.downloadedSubtitle?.name;
  let autoRequest, directoryReady, choiceVersion = 0, pendingChoice, changingBitmap = false;
  const refresh = button('刷新夸克目录字幕', () => {
    autoRequest?.abort(); autoRequest = null; state.autoStatus = '';
    drawAutomatic(); void loadAssociatedSubtitles();
  }, 'button small'); refresh.hidden = !assetId;
  const automatic = button('重新匹配', () => {
    if (autoRequest) { state.autoStatus = '已停止自动匹配字幕。'; overrideAutomatic(); status.textContent = state.autoStatus; return; }
    void matchAutomatically(true);
  }, 'button small');
  const directoryStatus = node('p', undefined, 'muted'); directoryStatus.hidden = !assetId;
  directoryStatus.setAttribute('aria-live', 'polite');
  directoryStatus.textContent = state.directoryMessage || (assetId ? '正在检查夸克目录字幕…' : '');
  const status = node('p', undefined, 'subtitle-status'); current.subtitleStatus = status;
  status.setAttribute('aria-live', 'polite');
  actions.append(automatic, refresh, bitmapSearch, importFile, input); panel.append(choices, directoryStatus, status, actions); host.insertBefore(panel, transport || null);
  current.alignSubtitleMenu?.();
  const active = () => player === current && current.subtitleState === state && current.subtitlePanel === panel;
  function drawAutomatic() {
    automatic.textContent = autoRequest ? '停止匹配' : state.autoStatus || state.selected || state.manualChoice ? '重新匹配' : '自动匹配';
    automatic.hidden = !assetId || !current.video || state.selected.startsWith('bitmap:');
    automatic.disabled = pendingChoice !== undefined;
  }
  function overrideAutomatic() {
    state.manualChoice = true;
    autoRequest?.abort(); autoRequest = null;
    stopEmbeddedRead();
    drawAutomatic();
  }
  const draw = () => {
    for (const id of state.documents.keys()) {
      if (id.startsWith('embedded:') && id !== state.selected && id !== pendingChoice) state.documents.delete(id);
    }
    const focus = choices.contains(document.activeElement) ? document.activeElement.dataset.subtitleChoice : undefined;
    const rows = new Map();
    const row = (id, title, detail = '', accessibleName = title) => {
      const option = button('', () => void selectSubtitle(id), 'subtitle-choice');
      option.dataset.subtitleChoice = id;
      option.setAttribute('aria-pressed', String(id === state.selected));
      option.setAttribute('aria-label', accessibleName);
      option.title = accessibleName;
      option.disabled = changingBitmap;
      if (id === pendingChoice) option.setAttribute('aria-busy', 'true');
      const label = node('span', undefined, 'subtitle-choice-label'); label.append(node('strong', title));
      if (detail) label.append(node('small', detail));
      option.append(label); rows.set(id, option); return option;
    };
    const group = name => {
      const container = node('div', undefined, 'subtitle-group');
      container.setAttribute('role', 'group'); container.setAttribute('aria-label', name);
      const heading = node('p', name, 'subtitle-group-heading'); heading.setAttribute('aria-hidden', 'true'); container.append(heading);
      return container;
    };
    choices.replaceChildren(row('', state.bitmapTracks.length || state.textTracks.length ? '关闭字幕' : '关闭外挂字幕'));
    if (state.textTracks.length && current.video) {
      const text = group('内嵌文字字幕');
      for (const track of state.textTracks) text.append(row(`embedded:${track.index}`, track.name, [languages[track.language], track.format].filter(Boolean).join(' · ')));
      choices.append(text);
    }
    if (state.bitmapTracks.length) {
      const bitmap = group('内嵌图像字幕');
      for (const track of state.bitmapTracks) bitmap.append(row(`bitmap:${track.index}`, track.name, `${track.format} · 刻录到画面`));
      choices.append(bitmap);
    }
    if (state.items.length) {
      const directory = group('夸克目录字幕');
      for (const item of state.items) directory.append(row(item.id, item.name));
      choices.append(directory);
    }
    const online = state.documents.get('online');
    const retained = state.selected.startsWith('online:') && !state.candidates.some(item => `online:${item.id}` === state.selected) ? state.documents.get(state.selected) : undefined;
    if (online || retained || state.candidates.length) {
      const results = group('在线字幕');
      if (online) results.append(row('online', online.name, online.cached ? '已保存到 NAS' : '', `${online.name}（${online.cached ? 'NAS 字幕' : '在线字幕'}）`));
      if (retained) results.append(row(state.selected, retained.name));
      for (const item of state.candidates) {
        const format = /\.(ass|ssa|srt|vtt)$/i.exec(item.label)?.[1].toUpperCase();
        const detail = [item.provider, item.language, format].filter(Boolean).join(' · ');
        results.append(row(`online:${item.id}`, item.label, detail, `${item.provider} · ${item.language} · ${item.label}`));
      }
      choices.append(results);
    }
    if (state.links?.length) {
      const manual = group('需在字幕网站确认');
      for (const link of state.links) manual.append(externalLink(link.label + ' ↗', link.sourceUrl, 'button small'));
      choices.append(manual);
    }
    const local = state.documents.get('manual');
    if (local) {
      const uploaded = group('本机字幕'); uploaded.append(row('manual', local.name)); choices.append(uploaded);
    }
    if (focus !== undefined) {
      const option = rows.get(focus) || rows.get(pendingChoice) || rows.get(state.selected);
      option?.focus({ preventScroll: true });
      if (tvMode) option?.scrollIntoView({ block: 'nearest' });
    }
    if (toggle) toggle.textContent = state.candidates.length && !state.selected ? `字幕（${state.candidates.length}）` : '字幕';
    drawAutomatic();
  };
  const request = async (url, { json = false, body, signal, selecting = false, timeoutMs = body ? 45000 : 15000 } = {}) => {
    const controller = new AbortController(), abort = () => controller.abort();
    const timer = setTimeout(abort, timeoutMs);
    if (selecting) { current.subtitleRead?.abort(); current.subtitleRead = controller; }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    (current.subtitleRequests ||= new Set()).add(controller);
    try {
      const response = await fetch(url, {
        credentials: 'same-origin', signal: controller.signal,
        ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) throw Object.assign(new Error(`字幕读取失败（${response.status}）。`), { status: response.status });
      const limit = (body ? 4 : 2) * 1024 * 1024;
      if (Number(response.headers.get('content-length')) > limit) throw new Error('字幕文件不能超过 2 MiB。');
      const text = await response.text(); if (new TextEncoder().encode(text).length > limit) throw new Error('字幕文件不能超过 2 MiB。');
      return json ? JSON.parse(text) : text;
    } finally {
      clearTimeout(timer); signal?.removeEventListener('abort', abort);
      current.subtitleRequests.delete(controller); if (current.subtitleRead === controller) delete current.subtitleRead;
    }
  };
  const onlineDocument = item => {
    if (typeof item?.name !== 'string' || !item.name.trim() || !['srt', 'vtt', 'ass'].includes(item.type) || typeof item.content !== 'string') throw new Error('在线字幕暂时无法读取，可重新匹配。');
    return { name: item.name, cues: subtitleCues(item.content, item.type) };
  };
  const onlineCandidates = result => ['found', 'ambiguous'].includes(result?.status) && Array.isArray(result.candidates)
    ? [...new Map(result.candidates.slice(0, 12).filter(item => item && /^[a-f0-9]{32}$/.test(item.id) &&
      typeof item.label === 'string' && item.label.trim() && Object.hasOwn(providers, item.provider) && Object.hasOwn(languages, item.language))
      .map(item => [item.id, { id: item.id, label: item.label.trim().slice(0, 240), provider: providers[item.provider], language: languages[item.language] }])).values()] : [];
  const replaceCandidates = result => {
    state.candidates = onlineCandidates(result);
    state.links = Array.isArray(result.links) ? result.links.slice(0, 3).filter(link => link?.label &&
      /^https:\/\/(?:www\.subhd\.cc\/a\/[a-zA-Z0-9_-]{1,64}|zimuku\.org\/detail\/\d{1,16}\.html)$/.test(link.sourceUrl)) : [];
    const visibleIds = new Set(state.candidates.map(item => `online:${item.id}`));
    for (const id of state.documents.keys()) if (id.startsWith('online:') && id !== state.selected && !visibleIds.has(id)) state.documents.delete(id);
  };
  const lookupOnline = ({ refresh, ...options }) => request('/api/quark/subtitles/auto', { ...options, json: true, body: { assetId, ...(refresh ? { refresh: true } : {}) }, timeoutMs: 65000 });
  const chooseOnline = candidateId => request('/api/quark/subtitles/choose', { json: true, body: { assetId, candidateId }, selecting: true });
  async function loadEmbeddedTracks(signal) {
    const version = choiceVersion;
    bitmapSearch.disabled = true; status.textContent = '正在检查原文件的内嵌字幕…';
    try {
      const data = await request('/api/transcode/bitmap-subtitles', { json: true, body: bitmapSource, signal });
      if (!active() || version !== choiceVersion || signal?.aborted) return;
      const tracks = list => (Array.isArray(list) ? list : []).slice(0, 32).filter(track => track && Number.isSafeInteger(track.index) && track.index >= 0 && track.index <= 1023 && typeof track.name === 'string' && typeof track.format === 'string');
      state.bitmapTracks = tracks(data.tracks);
      state.textTracks = assetId ? tracks(data.textTracks).filter(track => ['zh-Hans', 'zh-Hant', 'zh', 'other'].includes(track.language)) : [];
      bitmapSearch.textContent = '刷新' + searchLabel;
      status.textContent = state.textTracks.length ? '可直接选择内嵌文字字幕，只有图像字幕需要刻录。' : state.bitmapTracks.length ? '选择图像字幕后会从当前位置重新开始兼容播放。' : '原文件没有可用的' + searchLabel + '。';
      draw();
    } catch (error) {
      if (active() && version === choiceVersion && !signal?.aborted) status.textContent = error.name === 'AbortError' ? '检查内嵌字幕超时，可重试。' : '暂时无法检查内嵌字幕，可重试。';
    } finally { if (active()) bitmapSearch.disabled = false; }
  }
  // Only keep the current original-time window and one look-ahead window.
  const segmentSeconds = 90;
  const segmentPosition = () => Math.floor(playPosition(current) / segmentSeconds) * segmentSeconds;
  let embeddedRead;
  function stopEmbeddedRead() {
    embeddedRead?.controller.abort(); embeddedRead = null;
  }
  async function embeddedSegment(index, position, options) {
    const data = await request('/api/quark/subtitles/embedded', { ...options, json: true, body: { assetId, index, position }, timeoutMs: 60000 });
    if (!Number.isFinite(data?.start) || data.start < Math.max(0, position - 5) || data.start > position ||
        data.end !== position + segmentSeconds || typeof data.content !== 'string' || !/^WEBVTT(?:\s|$)/.test(data.content)) {
      throw new Error('内嵌字幕片段无效，可重新选择或切换字幕。');
    }
    return { position, cues: data.content.trim() === 'WEBVTT' ? [] : subtitleCues(data.content, 'vtt') };
  }
  async function embeddedDocument(track, options) {
    const part = await embeddedSegment(track.index, segmentPosition(), options);
    return { name: track.name, index: track.index, parts: [part], cues: part.cues };
  }
  function syncEmbedded() {
    if (!active() || !current.video || pendingChoice !== undefined || current.transcodeLoading || current.video.seeking || current.video.ended) return;
    const entry = state.documents.get(state.selected);
    if (!entry?.parts) return;
    const position = segmentPosition(), next = position + segmentSeconds, duration = playDuration(current);
    const need = entry.parts.some(part => part.position === position) ? next : position;
    if (embeddedRead && embeddedRead.position !== need) stopEmbeddedRead();
    if (embeddedRead || need >= 86400 || entry.failed === need || entry.parts.some(part => part.position === need)) return;
    if (need === next && (current.video.paused || next - playPosition(current) > 45 || duration && next >= duration)) return;
    const controller = new AbortController();
    embeddedRead = { position: need, controller };
    const valid = () => active() && !controller.signal.aborted && state.documents.get(state.selected) === entry;
    void embeddedSegment(entry.index, need, { signal: controller.signal }).then(part => {
      if (!valid()) return;
      if (entry.autoChinese && part.cues.length && !hasChineseCues(part.cues)) {
        entry.failed = need;
        status.textContent = '此片段未识别到中文，请重新匹配字幕。';
        return;
      }
      const start = segmentPosition();
      if (need !== start && need !== start + segmentSeconds) return;
      entry.parts = [...entry.parts, part].filter(item => item.position === start || item.position === start + segmentSeconds);
      // The service includes a five-second lead-in for lines spanning the boundary.
      const unique = new Map();
      for (const item of entry.parts) for (const cue of item.cues) unique.set(`${cue.start}:${cue.text}`, cue);
      entry.cues = [...unique.values()].sort((a, b) => a.start - b.start);
      delete entry.failed;
      applySubtitleTrack(current);
    }).catch(() => {
      if (!valid()) return;
      entry.failed = need;
      status.textContent = '内嵌字幕片段读取失败，可重新选择此轨道或切换其他字幕。';
    }).finally(() => { if (embeddedRead?.controller === controller) embeddedRead = null; });
  }
  if (assetId && current.video) {
    for (const event of ['timeupdate', 'seeked', 'loadeddata']) current.video.addEventListener(event, syncEmbedded);
  }
  async function changeBurnedSubtitle(index) {
    if (current.bitmapSubtitle === index && current.burnedBitmapSubtitle === index && !current.failed) return;
    const previous = current.burnedBitmapSubtitle;
    changingBitmap = true; importFile.disabled = true; current.bitmapSubtitle = index;
    status.textContent = index === undefined ? '正在关闭图像字幕…' : '正在准备刻录图像字幕…'; draw();
    try {
      await startCompatibility(current, playPosition(current));
      if (active() && (current.failed || current.burnedBitmapSubtitle !== index)) {
        current.bitmapSubtitle = previous;
        throw new Error('图像字幕切换未完成，请查看播放器提示。');
      }
    } finally { changingBitmap = false; importFile.disabled = false; }
  }
  const selectSubtitle = async initial => {
    if (changingBitmap) return;
    const version = ++choiceVersion;
    current.subtitleRead?.abort(); overrideAutomatic(); status.textContent = '';
    let selected = initial;
    pendingChoice = selected || undefined;
    draw();
    const stillSelected = () => active() && version === choiceVersion;
    try {
      const bitmap = state.bitmapTracks.find(track => selected === `bitmap:${track.index}`);
      if (bitmap) {
        await changeBurnedSubtitle(bitmap.index);
        if (stillSelected()) { state.selected = selected; status.textContent = '已启用图像字幕刻录。'; }
        return;
      }
      const embedded = state.textTracks.find(track => selected === `embedded:${track.index}`);
      if (selected && (embedded || !state.documents.has(selected))) {
        status.textContent = '正在读取字幕…';
        const candidate = state.candidates.find(item => `online:${item.id}` === selected);
        let entry;
        if (embedded) {
          entry = await embeddedDocument(embedded, { selecting: true });
        } else if (candidate) {
          const isSameRelease = item => item.label === candidate.label && item.provider === candidate.provider && item.language === candidate.language;
          const uniqueRelease = state.candidates.filter(isSameRelease).length === 1;
          let result = await chooseOnline(candidate.id);
          if (result?.status === 'expired' && stillSelected()) {
            status.textContent = '在线字幕选项已过期，正在重新匹配…';
            const fresh = await lookupOnline({ selecting: true, refresh: true });
            if (!stillSelected()) return;
            replaceCandidates(fresh);
            if (fresh?.status === 'found' && state.selected !== 'online') state.documents.set('online', onlineDocument(fresh.subtitle));
            const same = state.candidates.filter(isSameRelease);
            if (!uniqueRelease || same.length !== 1) throw new Error('在线字幕已更新，请重新选择。');
            selected = pendingChoice = `online:${same[0].id}`; draw();
            result = await chooseOnline(same[0].id);
          }
          if (!stillSelected()) return;
          if (result?.status === 'missing') throw new Error('字幕源未返回这份文件，可选择另一项。');
          if (result?.status === 'expired') throw new Error('选项再次过期，可点击重新匹配。');
          entry = onlineDocument(result?.status === 'found' ? result.subtitle : null);
        } else {
          const item = state.items.find(value => value.id === selected);
          entry = { name: item.name, cues: subtitleCues(await request(item.url, { selecting: true }), item.type) };
          if (!state.items.some(value => value.id === selected)) throw new Error('该目录字幕已不可用，可刷新目录。');
        }
        if (!stillSelected()) return;
        state.documents.set(selected, entry);
      }
      if (stillSelected() && (current.bitmapSubtitle !== undefined || current.burnedBitmapSubtitle !== undefined)) await changeBurnedSubtitle(undefined);
      if (stillSelected()) { state.selected = selected; status.textContent = selected ? '字幕已加载。' : ''; applySubtitleTrack(current); }
    } catch (error) {
      if (!stillSelected()) return;
      status.textContent = error.name === 'AbortError' ? '字幕读取超时，可重新选择。' : error.message;
    } finally {
      if (stillSelected()) { pendingChoice = undefined; draw(); syncEmbedded(); }
    }
  };
  input.addEventListener('change', async () => {
    const file = input.files[0]; if (!file) return;
    const version = choiceVersion;
    try {
      const type = /\.(srt|vtt|ass)$/i.exec(file.name)?.[1]?.toLowerCase(); if (!type) throw new Error('请选择 SRT、VTT 或 ASS 字幕。');
      if (file.size > 2 * 1024 * 1024) throw new Error('字幕文件不能超过 2 MiB。');
      const bytes = new Uint8Array(await file.arrayBuffer()); let text;
      try {
        const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : '';
        if (bom) text = new TextDecoder(bom, { fatal: true }).decode(bytes);
        else { try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = new TextDecoder('gb18030', { fatal: true }).decode(bytes); } }
      } catch { throw new Error('无法识别字幕编码，请另存为 UTF-8 后重试。'); }
      const cues = subtitleCues(text, type); if (!active() || version !== choiceVersion) return;
      if (current.bitmapSubtitle !== undefined || current.burnedBitmapSubtitle !== undefined) await changeBurnedSubtitle(undefined);
      if (!active() || version !== choiceVersion) return;
      ++choiceVersion; current.subtitleRead?.abort(); pendingChoice = undefined; overrideAutomatic();
      state.documents.set('manual', { name: file.name, cues }); state.selected = 'manual'; draw(); status.textContent = '本机字幕已添加。'; applySubtitleTrack(current);
    } catch (error) { if (active() && version === choiceVersion) status.textContent = error.message; }
    finally { input.value = ''; }
  });
  async function matchAutomatically(refreshOnline = false) {
    if (!assetId || !current.video || !active() || autoRequest || pendingChoice !== undefined || changingBitmap) return;
    if (!refreshOnline && (state.selected || state.manualChoice || state.autoStatus)) return;
    const previous = state.selected;
    state.manualChoice = false; state.autoStatus = '';
    const attempt = autoRequest = new AbortController(), { signal } = attempt;
    const stillMatching = () => active() && autoRequest === attempt && !state.manualChoice && state.selected === previous;
    drawAutomatic(); status.textContent = '正在自动匹配字幕…';
    const apply = (id, entry) => {
      if (!stillMatching()) return false;
      if (!hasChineseCues(entry.cues)) return false;
      if (entry.parts) entry.autoChinese = true;
      stopEmbeddedRead();
      state.documents.set(id, entry); state.selected = id;
      draw(); applySubtitleTrack(current); syncEmbedded();
      status.textContent = entry.parts ? '已自动加载原文件的内嵌中文字幕。' : entry.cached ? '已加载 NAS 中的字幕。' : id === 'online' ? '已自动加载在线字幕。' : '已自动加载夸克目录字幕。';
      return true;
    };
    const loadDirectory = async item => {
      if (!item || !stillMatching()) return false;
      try { return apply(item.id, { name: item.name, cues: subtitleCues(await request(item.url, { signal }), item.type) }); }
      catch { return false; }
    };
    try {
      const regularTracks = () => state.items.filter(item => !/(?:^|[.\s_\[\]()-])forced(?=$|[.\s_\[\]()-])|强制字幕|仅译/i.test(item.name));
      const loadChinese = async () => {
        const chinese = regularTracks().filter(item => item.language === 'zh');
        const simplified = chinese.filter(item => /简体|简中|简英|(?:^|[.\s_\[\]()-])(?:chs|sc|zh-cn|zh-hans)(?=$|[.\s_\[\]()-])/i.test(item.name));
        const preferred = chinese.length === 1 ? chinese[0] : simplified.length === 1 ? simplified[0] : null;
        if (preferred && await loadDirectory(preferred)) return true;
        if (preferred && chinese.length === 2 && await loadDirectory(chinese.find(item => item !== preferred))) return true;
        if (!stillMatching() || !current.quarkState?.autoDownloadSubtitles) return false;
        if (!state.textTracks.length && !bitmapSearch.disabled) await loadEmbeddedTracks(signal);
        if (!stillMatching()) return false;
        const track = ['zh-Hans', 'zh', 'zh-Hant'].map(language => state.textTracks.find(item => item.language === language)).find(Boolean);
        if (!track) return false;
        status.textContent = '正在读取内嵌中文字幕…';
        try { return apply(`embedded:${track.index}`, await embeddedDocument(track, { signal })); }
        catch { return false; }
      };
      const preferSaved = hasDownloadedSubtitle();
      if (!refreshOnline && !preferSaved && await loadChinese()) return;
      if (!stillMatching()) return;
      let result;
      try {
        const search = () => lookupOnline({ signal, refresh: refreshOnline }).catch(error => {
          if (error instanceof TypeError || [502, 503, 504].includes(error.status)) return { status: 'unavailable' };
          throw error;
        });
        result = await search();
        if (!stillMatching()) return;
        if (!refreshOnline && result?.status === 'unavailable') {
          status.textContent = '在线字幕暂时无法读取，稍后自动重试一次…';
          await new Promise(resolve => setTimeout(resolve, 2500));
          if (!stillMatching()) return;
          result = await search();
        }
        if (!stillMatching()) return;
        if (result?.status) { replaceCandidates(result); draw(); }
        if (result?.status === 'found') {
          const entry = onlineDocument(result.subtitle);
          if (apply('online', { ...entry, cached: result.cached })) return;
        }
      } catch { /* 在线匹配失败时仍可使用目录字幕。 */ }
      if (!refreshOnline && stillMatching()) {
        if (preferSaved) {
          await directoryReady;
          if (await loadChinese()) return;
        }
        const regular = regularTracks();
        if (regular.length === 1 && !regular[0].language && await loadDirectory(regular[0])) return;
      }
      if (!stillMatching()) return;
      switch (result?.status) {
        case 'unconfigured': state.autoStatus = '可在资源设置配置在线字幕源。'; break;
        case 'missing': state.autoStatus = '未找到匹配的在线字幕。'; break;
        case 'ambiguous': state.autoStatus = state.candidates.length ? '找到可选的在线字幕，请从「在线字幕」选择。'
          : state.links?.length ? '部分字幕需在原站确认，下载后可添加本机文件。' : '未能确认适配当前视频的在线字幕。'; break;
        default: state.autoStatus = '在线字幕暂时无法读取，可重试自动匹配，或添加本机字幕。';
      }
      status.textContent = state.autoStatus + (previous ? ' 已保留当前字幕。' : '');
    } finally {
      if (autoRequest === attempt) { autoRequest = null; if (active()) drawAutomatic(); }
    }
  }
  async function loadAssociatedSubtitles() {
    if (!assetId || refresh.disabled || player !== current || current.subtitleState !== state) return;
    refresh.disabled = true; directoryStatus.textContent = '正在检查夸克目录字幕…';
    try {
      const data = await request(`/api/quark/subtitles?${new URLSearchParams({ assetId })}`, { json: true });
      if (!active()) return;
      state.items = (Array.isArray(data.subtitles) ? data.subtitles : []).slice(0, 60).filter(item => {
        try { const url = new URL(item.url, location.origin); return typeof item.id === 'string' && !['manual', 'online'].includes(item.id) && !/^(?:online|bitmap|embedded):/.test(item.id) && item.id && typeof item.name === 'string' && ['srt', 'vtt', 'ass'].includes(item.type) && url.origin === location.origin && !url.username && !url.password && url.pathname === '/api/quark/subtitle' && url.searchParams.get('assetId') === assetId && url.searchParams.get('subtitleId') === item.id; } catch { return false; }
      });
      if (state.selected && !['manual', 'online'].includes(state.selected) && !/^(?:online|bitmap|embedded):/.test(state.selected) && !state.items.some(item => item.id === state.selected)) { state.selected = ''; clearSubtitleTrack(current); }
      state.loaded = true; draw();
      state.directoryMessage = state.items.length ? `夸克目录字幕 ${state.items.length} 个` : '当前视频目录没有匹配的字幕。';
      if (typeof data.reason === 'string' && data.reason) state.directoryMessage += ` ${data.reason.slice(0, 240)}`;
      directoryStatus.textContent = state.directoryMessage;
    } catch (error) {
      if (active()) directoryStatus.textContent = error.name === 'AbortError' ? '夸克目录字幕读取超时，可刷新重试。' : '夸克目录字幕暂时无法读取，可刷新重试。';
    }
    finally { if (active()) { refresh.disabled = false; void matchAutomatically(); } }
  }
  draw(); applySubtitleTrack(current);
  if (state.selected && !state.documents.has(state.selected)) void selectSubtitle(state.selected);
  if (state.autoStatus && !state.manualChoice) status.textContent = state.autoStatus;
  if (assetId && !state.loaded) directoryReady = loadAssociatedSubtitles();
  // A NAS copy is available even when listing the remote folder is slow.
  if (!directoryReady || hasDownloadedSubtitle()) void matchAutomatically();
}

function returnFromQuark(current) {
  if (player !== current) return;
  if (current.quarkOnly) { if (current.quarkState.ready?.assetId === current.quarkAsset) { current.quarkState.ready.position = playPosition(current); delete current.quarkState.ready.resume; } mountQuarkStub(current.detail, current.quarkState, current.episode); }
  else void startEpisode(current.detail, current.line, current.episode, playPosition(current), { tried: new Set(), quarkState: current.quarkState, quarkAutomatic: false });
}

function restartQuarkFromBeginning(current) {
  if (player !== current || current.compatibilityErrorCode !== 'TRANSCODE_INPUT_NOT_SEEKABLE') return;
  current.quarkRestartPosition = playPosition(current); current.introHandled = true;
  void startCompatibility(current, 0);
}

function officialQualityOptions(value) {
  const rows = [], ids = new Set();
  for (const item of (Array.isArray(value) ? value : []).slice(0, 8)) {
    try {
      const url = new URL(item.url, location.origin);
      if (!/^[a-z0-9_-]{1,32}$/i.test(item.id) || ids.has(item.id) || !['hls', 'mp4'].includes(item.type) || typeof item.label !== 'string' || !item.label.trim() || url.origin !== location.origin || url.username || url.password || !url.pathname.startsWith('/api/quark/media/')) continue;
      ids.add(item.id); rows.push({ ...item, label: item.label.slice(0, 80), url: url.href });
    } catch { /* 忽略无效的播放档位。 */ }
  }
  return rows;
}

function refreshPlaybackQuality(current) {
  if (player !== current || !current.qualitySelect) return;
  const select = current.qualitySelect;
  select.replaceChildren();
  if (current.transcoded) {
    for (const height of [2160, 1080, 720]) select.append(new Option(height === 2160 ? '最高4K' : `最高${height}p`, `transcode-${height}`));
    select.value = `transcode-${current.transcodeQuality || 720}`; select.hidden = false;
  } else if (current.quarkQualities?.length) {
    if (current.quarkDefault.quality === '自动画质') select.append(new Option('自动画质', '-1'));
    for (const option of current.quarkQualities) select.append(new Option(option.label, option.id));
    select.value = current.quarkQuality || '-1'; select.hidden = false;
  } else {
    select.append(new Option('自动画质', '-1'));
    const heights = new Set();
    for (const [index, level] of (current.qualityLevels || []).entries()) {
      const height = level.height;
      if (!Number.isInteger(height) || height < 144 || height > 4320 || heights.has(height)) continue;
      heights.add(height); select.append(new Option(height === 2160 ? '4K' : `${height}p`, String(index)));
    }
    select.hidden = heights.size < (current.quarkAsset ? 1 : 2);
  }
  select.disabled = Boolean(current.transcodeLoading);
  current.updatePlaybackMode?.();
}

async function switchOfficialQuality(current, option, id) {
  if (player !== current || current.transcoded) return;
  current.manualOfficialQuality = id !== '-1';
  const instance = hls, absolute = value => { try { return new URL(value, location.origin).href; } catch { return ''; } };
  const level = instance?.levels?.findIndex(row => (Array.isArray(row.url) ? row.url : [row.url]).some(value => absolute(value) === option.url));
  if (!current.failed && !current.qualitySwitch && instance && (id === '-1' && current.url === current.quarkDefault.url || level >= 0)) {
    current.quarkQuality = id; instance.currentLevel = id === '-1' ? -1 : level; refreshPlaybackQuality(current); return;
  }
  const position = playPosition(current), version = (current.qualityVersion || 0) + 1;
  current.qualityVersion = version; current.qualitySwitch = { paused: current.qualitySwitch?.paused ?? current.video.paused, loading: false };
  if (!current.video.paused) {
    current.qualityPausing = version;
    await new Promise(resolve => { current.video.addEventListener('pause', resolve, { once: true }); current.video.pause(); });
    if (current.qualityPausing === version) delete current.qualityPausing;
  }
  if (player !== current || current.qualityVersion !== version) return;
  current.position = position; current.quarkPaused = current.qualitySwitch.paused; current.qualitySwitch.loading = true;
  current.quarkQuality = id; current.url = option.url; current.type = option.type; current.failed = false; current.recovering = false;
  current.quarkUrl = option.url;
  current.video.preload = 'auto'; refreshPlaybackQuality(current); void loadMedia(current, '正在切换官方画质…');
}

async function playQuark(current, assetId, valid = () => true, flow, compatibilityFailure = '') {
  if (player !== current || !current.catalog || !valid()) return;
  const stamp = routeVersion, scope = adScope(current);
  current.quarkPlaybackRequest?.abort();
  const controller = current.quarkPlaybackRequest = new AbortController();
  const changingAsset = (current.quarkSelectedAsset || current.quarkAsset) !== assetId;
  current.quarkSelectedAsset = assetId;
  if (current.quarkOnly || current.quarkAsset === assetId) {
    if (changingAsset && current.quarkPlaybackStatus === 'loading') current.refreshQuarkPlayback?.();
    else setQuarkPlaybackStatus(current, 'loading');
  }
  try {
    const body = compatibilityFailure ? { assetId, officialSdrFallback: true } : { assetId };
    const [data, preferences] = await Promise.all([api('/api/quark/playback', { method: 'POST', body, timeoutMs: 35000, signal: controller.signal }), current.preferences || playbackPreferences(current.detail)]);
    if (controller.signal.aborted || player !== current || stamp !== routeVersion || scope !== adScope(current) || !valid()) return;
    const qualities = officialQualityOptions(data.qualityOptions), defaultQuality = { url: new URL(data.url, location.origin).href, type: data.type, quality: data.quality }, manualQuality = current.manualOfficialQuality && !current.transcoded && current.quarkQualities?.find(option => option.id === current.quarkQuality);
    if (manualQuality) {
      const identity = row => JSON.stringify([row.type, row.width, row.height, row.label, row.videoCodec, row.audioCodec]);
      const selected = qualities.find(row => identity(row) === identity(manualQuality));
      if (!selected) throw new Error('所选官方画质暂不可用，请选择其他画质。');
      data.url = selected.url; data.type = selected.type;
    }
    const url = new URL(data.url, location.origin);
    if (url.origin !== location.origin || url.username || url.password || !url.pathname.startsWith('/api/') || !['hls', 'mp4', 'mkv', 'webm', 'avi', 'mpegts'].includes(data.type) || data.assetId !== assetId) throw new Error('网盘返回了无效的播放地址。');
    if (compatibilityFailure && (data.colorSpace !== 'sdr' || data.requiresCompatibility !== false || !['hls', 'mp4'].includes(data.type) || !url.pathname.startsWith('/api/quark/media/'))) throw new Error('夸克未返回可直接播放的已核验 SDR 线路。');
    const ready = current.quarkState?.ready, saved = library.history.find(record => record.source === 'quark-library' && record.quarkAsset === assetId);
    const audio = compatibilityFailure && current.video ? { muted: current.video.muted, volume: current.video.volume } : undefined;
    const bitmapSubtitle = !changingAsset && !compatibilityFailure ? current.bitmapSubtitle : undefined;
    const position = current.quarkOnly && current.quarkAsset !== assetId ? ready?.assetId === assetId && Number.isFinite(ready.position) ? ready.position : Number.isFinite(saved?.position) ? saved.position : 0 : playPosition(current), request = ++playVersion; void stopPlayer(false);
    player = { detail: current.detail, line: current.line, episode: current.episode, episodeName: current.quarkOnly ? ready?.name || current.episodeName : current.episodeName, position, started: true, catalog: true, quarkOnly: current.quarkOnly === true, flow: flow || { tried: new Set() }, request, stamp, mode: 'direct', preferences: normalizePreferences(preferences), quarkAsset: assetId, quarkPlaybackStatus: 'loading', quarkVersion: typeof data.version === 'string' ? data.version : JSON.stringify(data.quality ?? 'default'), requiresCompatibility: data.requiresCompatibility === true, quarkState: current.quarkState, quarkUrl: url.href, originalUrl: current.originalUrl || current.url, url: url.href, type: data.type, introHandled: current.introHandled };
    player.quarkQualities = qualities; player.manualOfficialQuality = Boolean(manualQuality);
    player.quarkColorSpace = data.colorSpace;
    player.quarkOfficialFallback = !!compatibilityFailure;
    player.bitmapSubtitle = bitmapSubtitle;
    if (bitmapSubtitle !== undefined) player.requiresCompatibility = true;
    player.quarkDefault = defaultQuality;
    player.quarkQuality = player.quarkQualities.find(option => option.url === url.href)?.id || '-1';
    mountPlayer(player, audio);
  } catch (error) {
    if (controller.signal.aborted || player !== current || stamp !== routeVersion || !valid()) return;
    if (!compatibilityFailure && flow?.quarkRefreshTried && current.quarkAsset === assetId && !current.quarkPaused && !flow.transcodeTried && (!error.status || error.status >= 500 || error.status === 408)) {
      current.quarkRefreshing = false; void startCompatibility(current, playPosition(current), true); return;
    }
    current.failed = true; current.note.textContent = compatibilityFailure ? `${compatibilityFailure}。官方线路也未启动（${error.message}）` : `夸克播放未启动：${error.message}`; current.note.className = 'player-note error-message'; setQuarkPlaybackStatus(current, 'error'); notify(current.note.textContent, true);
  } finally { if (current.quarkPlaybackRequest === controller) delete current.quarkPlaybackRequest; }
}

function mountQuark(current) {
  const host = $('#quark-resources'); if (!host || !current.quarkOnly) return;
  current.cancelQuarkSearch?.();
  const panel = node('section', undefined, 'quark-resources'); panel.append(node('h3', `夸克 · ${displayTitle(current.detail)}`));
  const feedback = node('p', '正在按作品名称查找夸克分享…', 'muted'); feedback.setAttribute('aria-live', 'polite');
  const choices = node('div', undefined, 'quark-choices'), result = node('div', undefined, 'quark-ready'); panel.append(feedback, choices, result); host.replaceChildren(panel);
  const state = current.quarkState ||= { resources: [], files: [], version: 0 };
  const savedPanel = node('details', undefined, 'quark-saved'); savedPanel.open = true; savedPanel.hidden = true;
  const savedSummary = node('summary', '已转存文件'), savedBody = node('div', undefined, 'quark-saved-body');
  savedPanel.append(savedSummary, savedBody); panel.insertBefore(savedPanel, feedback);
  const unverified = node('details'); unverified.hidden = true; unverified.className = 'quark-unverified'; panel.append(unverified);
  function showUnverified(rows) {
    const links = new Map();
    for (const row of (Array.isArray(rows) ? rows : []).slice(0, 50)) {
      try {
        const url = new URL(row.url), match = /^\/s\/([a-z0-9]{6,32})\/?$/i.exec(url.pathname), pwd = url.searchParams.get('pwd') || '';
        if (url.protocol !== 'https:' || url.hostname !== 'pan.quark.cn' || url.port || url.username || url.password || !match || !/^[A-Za-z0-9]{0,16}$/.test(pwd)) continue;
        const folder = /^#\/list\/share\/([a-f0-9]{32})\/?$/i.exec(url.hash)?.[1];
        if (/^#\/list\//i.test(url.hash) && !folder && url.hash !== '#/list/share/0') continue;
        const safe = `https://pan.quark.cn/s/${match[1]}${pwd ? `?pwd=${pwd}` : ''}${folder ? '#/list/share/' + folder : ''}`;
        links.set(safe, externalLink(typeof row.name === 'string' && row.name.trim() ? row.name.slice(0, 240) : '未标注片名的分享', safe, 'button subtle small'));
      } catch { /* 忽略不符合公开分享格式的外链。 */ }
    }
    unverified.replaceChildren(node('summary', '片名待确认的公开链接（不自动转存）'), ...links.values()); unverified.hidden = !links.size;
    return links.size;
  }
  showUnverified(state.unverified);
  const valid = () => player === current && current.stamp === routeVersion && host.contains(panel);
  let searchVersion = 0, loading = false, canTransfer = false, autoTransfer = false;
  const retry = button('重试搜索', () => void load({ webSearch: true, restart: true, automatic: false }), 'button small'); retry.hidden = true;
  const more = button('查找更多公开资源', () => void load({ webSearch: true }), 'button small'); more.disabled = true;
  const telegram = button('查找 Telegram 资源', () => void load({ qas: true, automatic: false }), 'button small'); telegram.hidden = telegram.disabled = true;
  const channelStatus = node('p', '', 'muted'); channelStatus.hidden = true;
  const telegramNote = node('p', '点击查找 Telegram 资源后，可能向 Telegram 资源机器人发送 /start 消息。查询完成后再次点击，可尝试不同的片名写法。', 'muted');
  telegramNote.id = 'qas-telegram-note'; telegramNote.hidden = true; telegram.setAttribute('aria-describedby', telegramNote.id);
  const fileStatus = node('p', '', 'muted'); fileStatus.setAttribute('aria-live', 'polite');
  current.cancelQuarkSearch = () => { clearTimeout(current.quarkSearchTimer); delete current.quarkSearchTimer; searchVersion++; loading = false; discovery.removeAttribute('aria-busy'); fileStatus.textContent = ''; more.disabled = retry.disabled = telegram.disabled = false; };
  const googleQuery = new URLSearchParams({ q: [current.detail.title, current.detail.year, '夸克 网盘'].filter(Boolean).join(' '), hl: 'zh-CN', tbs: 'sbd:1' });
  const searchActions = node('div', undefined, 'settings-actions'); searchActions.append(retry, more, telegram, externalLink('用浏览器查 Google ↗', `https://www.google.com/search?${googleQuery}`, 'button subtle small')); panel.append(searchActions);
  const account = button('连接夸克账号', () => goto('settings'), 'button small'); account.hidden = true; searchActions.append(account);
  const accountNote = node('p', '公开分享可继续查找；转存和播放个人文件需要连接并启用夸克账号。', 'muted'); accountNote.hidden = true; panel.append(accountNote);
  panel.insertBefore(result, savedPanel);
  choices.setAttribute('aria-label', '查找并转存其他版本');
  const discovery = node('details', undefined, 'quark-discovery'), discoverySummary = node('summary', '搜索资源'); discovery.open = true;
  discovery.append(discoverySummary, feedback, channelStatus, choices, fileStatus, searchActions, telegramNote, accountNote, unverified); panel.append(discovery);
  let searchOnOpen = false;
  discovery.addEventListener('toggle', () => {
    if (discovery.open && searchOnOpen && !loading && valid()) void load({ webSearch: true, automatic: false });
  });
  let savedVersion = 0, savedLoaded = false;
  const savedButtons = [];
  const playbackStatus = assetId => assetId === (current.quarkSelectedAsset || current.quarkAsset) ? current.quarkPlaybackStatus : undefined;
  function refreshSavedButtons() {
    for (const { file, play } of savedButtons) {
      const status = playbackStatus(file.assetId);
      play.textContent = status === 'loading' ? '正在准备播放' : status === 'playing' ? '正在播放' : status === 'error' ? '重试播放此文件' : '播放此文件';
      play.disabled = !file.available || status === 'loading' || status === 'playing';
    }
  }
  const savedRefresh = button('刷新已转存文件', () => void loadSaved(), 'button subtle small');
  async function loadSaved() {
    if (!valid()) return;
    const focused = document.activeElement, preserveFocus = savedPanel.contains(focused) || result.contains(focused); let focusTarget;
    const version = ++savedVersion; savedRefresh.disabled = true;
    if (!canTransfer) { savedPanel.hidden = true; savedRefresh.disabled = false; return 0; }
    try {
      const data = await api(`/api/quark/saved?${new URLSearchParams(playbackSelection(current.detail, current.line, current.episode))}`);
      if (!valid() || version !== savedVersion) return;
      if (!Array.isArray(data.files)) throw new Error('已转存文件列表格式无效');
      const files = data.files, playable = files.filter(file => file.available).length;
      if (state.ready?.status === 'ready' && state.ready.assetId && !files.some(file => file.assetId === state.ready.assetId)) {
        delete state.ready; result.replaceChildren(); clearPreparedSubtitles();
        feedback.textContent = playable ? '可播放已转存文件，也可继续搜索其他版本。' : '未找到可播放的已转存文件，请搜索其他资源。';
      }
      savedPanel.hidden = files.length === 0; discoverySummary.textContent = files.length ? '搜索其他版本' : '搜索资源';
      if (!playable || !savedLoaded && !discovery.contains(document.activeElement)) discovery.open = playable === 0;
      savedLoaded = true;
      savedSummary.textContent = `已转存文件（${files.length}）`; savedBody.replaceChildren(); savedButtons.length = 0;
      if (!files.length) savedBody.append(node('p', '这部影片还没有已登记的转存文件。', 'muted'));
      for (const file of files) {
        const row = node('div', undefined, 'quark-saved-file'), info = node('div'); row.dataset.focusScope = `saved:${file.assetId}`;
        const downloaded = file.downloadedSubtitle?.name;
        if (state.ready?.assetId === file.assetId) state.ready.downloadedSubtitle = file.downloadedSubtitle;
        info.append(node('strong', file.name || '视频文件'), node('p', [fileSize(file.size), file.available ? '可播放' : file.reason || '转存处理中', downloaded && 'NAS 字幕已下载'].filter(Boolean).join(' · '), 'muted'));
        const extra = node('details'), summary = node('summary', '原始名称与字幕'); extra.append(summary);
        if (file.sourceName) extra.append(node('p', file.sourceName, 'muted'));
        for (const subtitle of Array.isArray(file.subtitles) ? file.subtitles : []) extra.append(node('p', `${subtitle.name} · ${subtitle.available ? '已转存' : subtitle.status === 'pending' ? '准备中' : '暂不可用'}`, 'muted'));
        if (downloaded) extra.append(node('p', `${downloaded} · 已保存到 NAS`, 'muted'));
        else if (!file.subtitles?.length) extra.append(node('p', '未登记配套字幕，可在播放器中刷新目录字幕。', 'muted'));
        info.append(extra);
        const play = button('播放此文件', () => { if (!valid()) return; current.cancelQuarkSearch(); ready({ ...file, resume: true }); void playQuark(current, file.assetId); }, 'button small');
        savedButtons.push({ file, play }); row.append(info, play); savedBody.append(row);
      }
      refreshSavedButtons();
      savedBody.append(savedRefresh);
      focusTarget = files.length ? savedRefresh : discoverySummary;
      return playable;
    } catch (error) { if (valid() && version === savedVersion) { savedPanel.hidden = false; savedButtons.length = 0; savedBody.replaceChildren(node('p', `已转存文件读取失败：${error.message}`, 'muted'), savedRefresh); focusTarget = savedRefresh; } }
    finally { if (valid() && version === savedVersion) { savedRefresh.disabled = false; if (preserveFocus && focusTarget && (focused === savedRefresh || !focused.isConnected) && [focused, document.body].includes(document.activeElement)) focusTarget.focus(); } }
  }
  function ready(data) {
    state.ready = data;
    const fileStatus = data.status === 'ready' ? (data.saved ? '文件已转存' : '文件已准备好') : data.status === 'pending' ? '正在准备' : '准备未完成';
    result.replaceChildren(node('p', `${data.name || '当前集'}：${fileStatus}`, 'muted'));
    if (data.renameReason) result.append(node('p', data.renameReason, 'muted'));
    if (data.status === 'ready' && data.assetId) {
      if (!current.video) mountSubtitles(current, panel, data.assetId);
      const status = playbackStatus(data.assetId), failed = status === 'error';
      if (failed) { const warning = node('p', quarkPlaybackMessage(current), 'muted'); warning.setAttribute('role', 'status'); result.append(warning); }
      const play = button(failed ? '重试夸克播放' : status === 'playing' ? '正在夸克播放' : status === 'loading' ? '正在准备夸克播放' : data.resume ? '继续播放已转存文件' : '夸克播放', () => { current.cancelQuarkSearch(); void playQuark(current, data.assetId); }, 'button primary small'); play.disabled = !canTransfer || status === 'loading' || status === 'playing'; result.append(play);
      if (failed && current.compatibilityErrorCode === 'TRANSCODE_INPUT_NOT_SEEKABLE') result.append(button('从头兼容播放', () => { current.cancelQuarkSearch(); restartQuarkFromBeginning(current); }, 'button small'));
      if (failed) result.append(button(current.quarkOnly ? '返回夸克资源' : '返回原线路', () => returnFromQuark(current), 'button small'));
    }
    if (data.reason) result.append(node('p', data.reason, 'muted'));
    if (data.status === 'ready' && typeof data.subtitleReason === 'string' && data.subtitleReason) result.append(node('p', data.subtitleReason, 'muted subtitle-warning'));
    if (data.code === 'QUARK_FOLDER_MISSING' && state.selection) {
      result.append(node('p', '恢复会新建专用目录，保留旧文件与转存记录；旧目录中的文件不再自动清理。', 'muted'));
      const repair = button('恢复专用目录并重试', async () => {
        if (!valid()) return;
        current.cancelQuarkSearch();
        const selection = state.selection, version = ++state.version;
        clearTimeout(current.quarkTimer); repair.disabled = true; transfer.disabled = true; feedback.textContent = '正在恢复夸克专用目录…';
        try {
          await api('/api/quark/folder/repair', { method: 'POST', body: {}, timeoutMs: 60000 });
          if (valid() && version === state.version) await prepare(selection.resource, selection.file, false);
        } catch (error) { if (valid() && version === state.version) feedback.textContent = `目录恢复未完成：${error.message}`; }
        finally { if (valid() && version === state.version) { repair.disabled = false; transfer.disabled = !state.files.some(file => file.id === fileSelect.value); } }
      }, 'button primary small');
      result.append(repair);
    }
    if (data.status === 'pending' && state.selection) result.append(button('刷新准备状态', () => void prepare(state.selection.resource, state.selection.file), 'button small'));
  }
  async function prepare(resource, file, automatic = false, remaining = 11) {
    if (!valid() || !canTransfer) return;
    current.cancelQuarkSearch();
    clearTimeout(current.quarkTimer);
    const version = ++state.version; transfer.disabled = true; feedback.textContent = '正在为当前单集准备夸克版本…';
    state.selection = { resource, file };
    try {
      const data = await api('/api/quark/prepare', { method: 'POST', body: { ...playbackSelection(current.detail, current.line, current.episode), shareId: resource.id, fileId: file.id, auto: automatic }, timeoutMs: 60000 });
      if (!valid() || version !== state.version) return;
      if (data.needsSelection) { feedback.textContent = data.reason || '无法唯一匹配当前集，请核对并选择一个视频文件。'; return; }
      ready(data);
      void loadSaved();
      if (data.status === 'ready' && data.assetId && current.quarkOnly) feedback.textContent = '当前文件已准备，请点击夸克播放。';
      else if (data.status === 'ready' && data.assetId && current.quarkAsset !== data.assetId) {
        feedback.textContent = '已转存，正在自动切换夸克播放…';
        await playQuark(current, data.assetId, () => valid() && version === state.version);
        if (valid() && version === state.version) feedback.textContent = '自动切换未完成，普通线路继续播放；可点击夸克播放重试。';
      } else if (data.status === 'pending') {
        feedback.textContent = remaining > 0 ? current.quarkOnly ? '转存仍在处理，准备完成后请点击夸克播放。' : '转存仍在处理，普通线路继续播放；完成后会自动切换。' : '仍未准备完成，已暂停自动检查。可点击刷新准备状态继续等待。';
        if (remaining > 0) current.quarkTimer = setTimeout(() => { if (valid() && version === state.version) void prepare(resource, file, automatic, remaining - 1); }, 5000);
      } else feedback.textContent = data.reason || '夸克准备未完成，普通线路继续播放。';
    } catch (error) { if (valid() && version === state.version) feedback.textContent = `夸克准备未完成：${error.message}`; }
    finally { if (valid() && version === state.version) transfer.disabled = !canTransfer || !state.files.some(file => file.id === fileSelect.value); }
  }
  const shareSelect = node('select'); shareSelect.setAttribute('aria-label', '夸克分享资源');
  const fileSelect = node('select'); fileSelect.setAttribute('aria-label', '夸克视频文件');
  const shareField = node(tvMode ? 'div' : 'label', undefined, 'quark-choice'); shareField.append(node('span', '分享资源'), shareSelect);
  const fileField = node(tvMode ? 'div' : 'label', undefined, 'quark-choice'); fileField.append(node('span', '视频文件'), fileSelect);
  mountTvQuarkChoice(shareSelect, '选择分享资源');
  mountTvQuarkChoice(fileSelect, '选择视频文件');
  const transfer = button('转存所选单集', () => { const resource = state.resources.find(value => value.id === shareSelect.value), file = state.files.find(value => value.id === fileSelect.value); if (resource && file) void prepare(resource, file); }, 'button small'); transfer.disabled = true;
  const publicLink = externalLink('查看公开分享 ↗', '', 'button subtle small');
  const actions = node('div', undefined, 'quark-actions'); actions.append(transfer, publicLink);
  function filePlaceholder(message) {
    fileField.removeAttribute('aria-busy');
    fileStatus.textContent = '';
    const option = node('option', message); option.value = ''; fileSelect.replaceChildren(option); fileSelect.disabled = true; fileSelect.title = message; state.files = []; transfer.disabled = true;
  }
  const resourceDate = resource => Number.isSafeInteger(resource.publishedAt) && resource.publishedAt > 0 ? resource.publishedAt : 0;
  function renderShareOptions(selected = '') {
    shareSelect.replaceChildren(); shareSelect.disabled = !state.resources.length;
    if (state.selectionRequired) { const blank = node('option', '请选择其他有效分享'); blank.value = ''; blank.disabled = true; shareSelect.append(blank); }
    for (const resource of state.resources) { const dated = resourceDate(resource) ? ` · 页面日期 ${new Date(resource.publishedAt).toLocaleDateString('zh-CN')}` : ''; const option = node('option', (resource.name || resource.id) + dated); option.value = resource.id; shareSelect.append(option); }
    if (state.resources.some(resource => resource.id === selected)) shareSelect.value = selected;
    else if (state.selectionRequired) shareSelect.value = '';
    const resource = state.resources.find(value => value.id === shareSelect.value), safe = httpUrl(resource?.url);
    shareSelect.title = resource?.name || resource?.id || '';
    if (safe) { publicLink.href = safe; publicLink.removeAttribute('aria-disabled'); } else { publicLink.removeAttribute('href'); publicLink.setAttribute('aria-disabled', 'true'); }
  }
  function renderFileOptions(selected = '') {
    const blank = node('option', '请选择当前集视频'); blank.value = ''; fileSelect.replaceChildren(blank); fileSelect.disabled = false;
    for (const file of state.files) { const option = node('option', `${file.name} · ${fileSize(file.size)}${file.match ? ' · 匹配当前集' : ''}`); option.value = file.id; fileSelect.append(option); }
    fileSelect.value = selected; transfer.disabled = !canTransfer || !fileSelect.value; fileSelect.title = state.files.find(file => file.id === fileSelect.value)?.name || '请选择当前集视频';
  }
  if (state.selectionRequired) {
    renderShareOptions(); filePlaceholder('所选分享已不可用，请选择其他分享');
  } else if (state.selection && state.resources.some(resource => resource.id === state.selection.resource.id) && state.files.some(file => file.id === state.selection.file.id)) {
    renderShareOptions(state.selection.resource.id); renderFileOptions(state.selection.file.id);
  } else filePlaceholder('请先选择分享资源');
  function clearPreparedSubtitles() {
    if (current.video) return;
    for (const request of current.subtitleRequests || []) request.abort();
    current.subtitlePanel?.remove(); clearSubtitleTrack(current);
    delete current.subtitlePanel; delete current.subtitleState; delete state.subtitle;
  }
  async function loadFiles(automatic = false, resetReady = true) {
    const resource = state.resources.find(value => value.id === shareSelect.value); if (!resource || !valid()) return;
    clearTimeout(current.quarkTimer); const version = ++state.version; if (resetReady) { delete state.ready; result.replaceChildren(); clearPreparedSubtitles(); } delete state.selection; filePlaceholder('正在读取视频文件…'); shareSelect.title = resource.name || resource.id; fileStatus.textContent = '正在核对当前集的视频文件…';
    fileField.setAttribute('aria-busy', 'true');
    const safe = httpUrl(resource.url); if (safe) { publicLink.href = safe; publicLink.removeAttribute('aria-disabled'); } else publicLink.removeAttribute('href');
    try {
      const data = await api(`/api/quark/files?${new URLSearchParams({ ...playbackSelection(current.detail, current.line, current.episode), shareId: resource.id })}`, { timeoutMs: 35000 });
      if (!valid() || version !== state.version) return;
      fileField.removeAttribute('aria-busy');
      state.files = Array.isArray(data.files) ? data.files : [];
      if (!state.files.length) { filePlaceholder('此分享暂无匹配的视频文件'); fileStatus.textContent = data.reason || '此分享未找到当前集的视频文件，请选择其他分享资源。'; return; }
      const matching = state.files.filter(file => file.match === true);
      renderFileOptions(autoTransfer && !data.ambiguous && matching.length === 1 ? matching[0].id : '');
      fileStatus.textContent = fileSelect.value ? autoTransfer ? '已核对当前影片或剧集，自动转存后可点击夸克播放。' : '已核对当前影片或剧集，请点击转存所选单集。' : '请在「视频文件」中核对文件名并手动选择。';
      if (automatic && autoTransfer && !data.ambiguous && matching.length === 1) void prepare(resource, matching[0], true);
    } catch (error) { if (valid() && version === state.version) { filePlaceholder('文件读取失败，请重试或切换分享'); fileStatus.textContent = `网盘文件暂时不可用：${error.message}`; result.replaceChildren(button('重试读取文件', () => { current.cancelQuarkSearch(); void loadFiles(); }, 'button small')); } }
  }
  shareSelect.addEventListener('change', () => { current.cancelQuarkSearch(); delete state.selectionRequired; void loadFiles(autoTransfer); }); fileSelect.addEventListener('change', () => { current.cancelQuarkSearch(); clearTimeout(current.quarkTimer); state.version++; delete state.ready; delete state.selection; result.replaceChildren(); clearPreparedSubtitles(); const file = state.files.find(value => value.id === fileSelect.value); transfer.disabled = !canTransfer || !file; fileSelect.title = file?.name || '请选择当前集视频'; const resource = state.resources.find(value => value.id === shareSelect.value); if (autoTransfer && resource && file) void prepare(resource, file); });
  async function load({ webSearch = false, restart = false, automatic = true, qas = false } = {}) {
    if (loading) return;
    if (webSearch || qas) searchOnOpen = false;
    if (webSearch || qas) discovery.open = true;
    current.cancelQuarkSearch(); loading = true; discovery.setAttribute('aria-busy', 'true');
    const search = searchVersion; let configured = false, pendingSearch = false, searchLimitMs = 60000; more.disabled = retry.disabled = telegram.disabled = true;
    const startedAt = Date.now(), initialResourceIds = new Set(state.resources.map(resource => resource.id));
    channelStatus.hidden = true;
    feedback.textContent = qas ? '正在查找 Telegram 资源…' : webSearch ? '正在查询 Google 和公开网页，按可确认的页面发布时间排序…' : '正在按作品名称查找夸克分享…';
    const currentSearch = () => valid() && search === searchVersion;
    function releaseSearchButtons() {
      if (!currentSearch()) return;
      discovery.removeAttribute('aria-busy');
      loading = false; more.disabled = retry.disabled = !configured; telegram.disabled = !configured || qas && pendingSearch;
    }
    function stopPolling() {
      pendingSearch = false;
      feedback.textContent = qas ? '已暂停检查 Telegram 资源，可再次查找。' : '已暂停自动检查，可点击重试搜索继续查找公开资源。';
      retry.hidden = qas;
    }
    try {
      const settings = await api('/api/quark/settings'); if (!currentSearch()) return;
      state.autoDownloadSubtitles = settings.autoDownloadSubtitles === true;
      telegram.hidden = telegramNote.hidden = settings.qasTelegramConfigured !== true;
      canTransfer = settings.configured === true && settings.enabled === true; account.hidden = accountNote.hidden = canTransfer; transfer.disabled = !canTransfer || !state.files.some(file => file.id === fileSelect.value);
      if (qas && telegram.hidden) { configured = current.quarkOnly || canTransfer; feedback.textContent = 'Telegram 资源搜索尚未配置。'; return; }
      const savedCount = await loadSaved(); if (!currentSearch()) return;
      autoTransfer = canTransfer && settings.autoSave === true;
      if (!canTransfer && !current.quarkOnly) { feedback.textContent = '连接并启用夸克后，可为当前单集准备网盘版本。'; choices.replaceChildren(button('设置夸克账号', () => goto('settings'), 'button small')); return; }
      configured = current.quarkOnly || canTransfer;
      if (savedCount > 0 && automatic && !webSearch && !qas) {
        searchOnOpen = !shareSelect.options.length && !discovery.open;
        if (shareSelect.options.length) choices.replaceChildren(shareField, fileField, actions);
        if (discovery.open && !shareSelect.options.length) {
          // The user entered discovery before the saved-file request completed.
          webSearch = true; automatic = false;
          if (state.ready) ready(state.ready);
        } else if (!state.ready?.assetId) { feedback.textContent = '可播放已转存文件，也可继续搜索其他版本。'; return; }
      }
      if (state.ready && !webSearch && !qas) { if (shareSelect.options.length) choices.replaceChildren(shareField, fileField, actions); ready(state.ready); feedback.textContent = current.quarkAsset === state.ready.assetId ? quarkPlaybackMessage(current) : '当前文件已准备，可点击夸克播放。'; if (savedCount || !state.ready.resume || current.quarkAsset) return; }
      let autoSaveAvailable = autoTransfer && automatic && !webSearch && !qas && !state.ready?.assetId && current.flow.quarkAutomatic !== false;
      let extended = false;
      async function update(poll = false) {
        if (!currentSearch()) return;
        discovery.setAttribute('aria-busy', 'true');
        loading = true; more.disabled = retry.disabled = telegram.disabled = true;
        try { for (;;) {
          if (!currentSearch()) return;
          const remainingMs = searchLimitMs - (Date.now() - startedAt);
          if (remainingMs <= 0) { stopPolling(); return; }
          const selection = playbackSelection(current.detail, current.line, current.episode);
          const query = new URLSearchParams({ ...selection, ...(webSearch ? { web: '1' } : {}), ...(restart && !poll ? { restart: '1' } : {}), ...(qas ? { qas: '1' } : {}), ...(poll ? { poll: '1' } : {}) });
          const timeoutMs = Math.min(35000, remainingMs);
          const data = qas && !poll ? await api('/api/quark/resources', { method: 'POST', body: { ...selection, qas: true }, timeoutMs })
            : await api(`/api/quark/resources?${query}`, { timeoutMs });
          if (!currentSearch()) return;
          if (data.validationPending === true) searchLimitMs = 100000;
          if (data.channelProgress) {
            const { attempted, total, failed } = data.channelProgress;
            channelStatus.textContent = `Telegram 公开频道已查询 ${attempted}/${total} 个` + (failed ? `，其中 ${failed} 个暂时无法读取` : '');
            channelStatus.hidden = false;
          }
          const selected = shareSelect.value || state.selection?.resource?.id || '', before = JSON.stringify(state.resources);
          const replace = data.resourceSnapshot === true && !qas;
          state.resources = [...new Map([...(replace ? [] : state.resources), ...(Array.isArray(data.resources) ? data.resources : [])].map(resource => [resource.id, resource])).values()].sort((a, b) => resourceDate(b) - resourceDate(a));
          state.unverified = [...new Map([...(replace ? [] : state.unverified || []), ...(Array.isArray(data.unverified) ? data.unverified : [])].map(resource => [resource.url, resource])).values()];
          if (replace && selected && !state.resources.some(resource => resource.id === selected)) {
            clearTimeout(current.quarkTimer); state.version++; delete state.selection; state.selectionRequired = true;
            filePlaceholder('所选分享已不可用，请选择其他分享'); renderShareOptions();
          }
          const unverifiedCount = showUnverified(state.unverified), pending = data.pending === true || data.validationPending === true, wasPending = pendingSearch;
          const hidden = Number.isSafeInteger(data.hiddenCount) && data.hiddenCount > 0 ? data.hiddenCount : 0;
          const counts = [state.resources.length ? '已找到 ' + state.resources.length + ' 条可用分享' : '',
            hidden ? '已排除 ' + hidden + ' 条不可用分享' : ''].filter(Boolean).join('，');
          retry.hidden = qas || !pending && (!!state.resources.length || !data.reason);
          pendingSearch = pending;
          if (!qas && !webSearch && !pending && !state.resources.length && Date.now() - startedAt < searchLimitMs) {
            webSearch = true; poll = false; autoSaveAvailable = false;
            extended = true; searchLimitMs = 100000;
            feedback.textContent = '暂未找到可用视频，正在继续查询 Google 和公开网页…';
            continue;
          }
          // A search started from a saved movie already runs in web mode.
          // If every candidate failed, advance once instead of replaying page one.
          if (webSearch && !qas && !extended && !pending && !state.resources.length && !unverifiedCount &&
              (hidden || data.moreAvailable === true) && Date.now() - startedAt < searchLimitMs) {
            extended = true; restart = false; poll = false; autoSaveAvailable = false; searchLimitMs = 100000;
            feedback.textContent = (counts ? counts + '。' : '') + '正在查找下一批公开资源…';
            continue;
          }
          if (state.resources.length) {
            if (!pending && !wasPending && !webSearch && !qas) feedback.textContent = counts + '。';
            shareSelect.disabled = false;
            if (before !== JSON.stringify(state.resources) || !shareSelect.options.length) renderShareOptions(selected);
            if (!choices.contains(shareField)) choices.replaceChildren(shareField, fileField, actions);
            if (!selected && !state.selectionRequired) { const runAutomatic = autoSaveAvailable; autoSaveAvailable = false; void loadFiles(runAutomatic, !state.ready?.resume && !savedCount); }
          } else if (!pending) {
            feedback.textContent = data.reason || `暂未找到“${current.detail.title}”的夸克分享，普通播放不受影响。`; choices.replaceChildren();
          }
          if (!pending && (qas || webSearch || unverifiedCount || wasPending && state.resources.length)) {
            const notes = data.reason ? [data.reason] : [], added = state.resources.filter(resource => !initialResourceIds.has(resource.id)).length;
            if (qas) {
              if (added) notes.push(`本轮各渠道共新增 ${added} 条可用分享，请核对当前集。`);
              else if (!data.reason) notes.push('本轮未发现新增可用分享。');
            }
            else if (webSearch && added) notes.unshift(`找到新增${added}条可用分享，请核对当前集。`);
            else if (webSearch && !state.resources.length && hidden) notes.unshift('未找到可用版本，已检查 ' + hidden + ' 条分享。');
            else if (webSearch && !data.hiddenCount && !unverifiedCount) notes.push('本轮未发现新增可用资源。');
            else if (wasPending && state.resources.length) notes.push('公开资源查找完成，可选择分享和当前集。');
            if (unverifiedCount) notes.push(`找到${unverifiedCount}条待确认链接，请展开后自行核对片名。`);
            if (state.selectionRequired) notes.push('所选分享已不可用，请重新选择分享和视频文件。');
            feedback.textContent = notes.join('；');
          }
          if (pending) {
            feedback.textContent = qas ? '正在等待 Telegram 资源结果…' : current.quarkOnly ? '正在继续查找公开资源…' : '正在继续查找公开资源，普通播放不受影响…';
            if (extended && !qas) feedback.textContent += ' 正在检查下一批。';
            if (!qas && counts) feedback.textContent += ' ' + counts + '。';
            if (data.validationPending) feedback.textContent += ' 正在核验分享目录中的视频…';
            if (Date.now() - startedAt < searchLimitMs) {
              const delay = Number.isFinite(data.retryAfterMs) ? Math.min(5000, Math.max(500, data.retryAfterMs)) : 1500;
              current.quarkSearchTimer = setTimeout(() => { if (currentSearch()) void update(true); }, Math.min(delay, searchLimitMs - (Date.now() - startedAt)));
            } else stopPolling();
          }
          break;
        } } catch (error) { if (currentSearch()) { pendingSearch = false; feedback.textContent = `${qas ? 'Telegram' : '夸克'}资源暂时不可用：${error.message}`; retry.hidden = qas; } }
        finally { releaseSearchButtons(); }
      }
      await update();
    } catch (error) { if (currentSearch()) { feedback.textContent = `${qas ? 'Telegram' : '夸克'}资源暂时不可用：${error.message}`; retry.hidden = qas; } }
    finally { releaseSearchButtons(); }
  }
  current.refreshQuarkPlayback = () => {
    if (!valid()) return;
    refreshSavedButtons();
    if (state.ready && playbackStatus(state.ready.assetId)) { ready(state.ready); feedback.textContent = quarkPlaybackMessage(current); }
  };
  void load();
}

async function startEpisode(data, line, episode, position = 0, flow = { tried: new Set() }) {
  let selected = data.lines[line]?.episodes[episode];
  if (!selected) return notify('当前剧集不可用，请重新选集。', true);
  const request = ++playVersion;
  const stamp = routeVersion;
  void stopPlayer(false);
  const host = $('#player-host'); host.replaceChildren(node('div', '正在准备播放…', 'loading'));
  flow.tried.add(data.source);
  const current = { detail: data, line, episode, episodeName: selected.name, url: selected.url, type: selected.type, position, mode: 'direct', catalog: true, flow, request, stamp, started: false, quarkState: flow.quarkState };
  player = current;
  data.selectionReference = current;
  renderSources(data, data.candidates || []); renderEpisodes(data);
  try {
    const valid = () => stamp === routeVersion && request === playVersion && player === current;
    const choices = [{ line, episode }, ...data.lines.map((candidate, index) => ({ line: index, episode: matchEpisode(candidate, selected.name, episode) })).filter(candidate => candidate.line !== line && candidate.episode >= 0)];
    let verified = false, failure;
    for (const choice of choices) {
      const result = await checkSelection(data, choice.line, choice.episode, valid);
      if (!valid()) return;
      if (!result.playable) { failure = result.error; continue; }
      ({ line, episode } = choice); selected = data.lines[line].episodes[episode];
      Object.assign(current, { line, episode, episodeName: selected.name, url: selected.url, type: selected.type });
      verified = true; break;
    }
    if (!verified) throw new Error(failure || '当前剧集暂无已验证可播放线路');
    const [playback, preferences] = await Promise.all([
      api(`/api/playback?${new URLSearchParams({ source: data.source, id: data.id, line, episode })}`),
      playbackPreferences(data),
    ]);
    if (stamp !== routeVersion || request !== playVersion || player !== current) return;
    data.selectedLine = line;
    Object.assign(current, playback, { url: playback.url || selected.url, type: playback.type || selected.type, started: true, preferences: normalizePreferences(preferences) });
    mountPlayer(current); renderSources(data, data.candidates || []); renderEpisodes(data);
  } catch (error) {
    if (stamp !== routeVersion || request !== playVersion || player !== current) return;
    const note = node('p', error.message, 'player-note error-message'); current.note = note;
    host.replaceChildren(note);
    if (['hls', 'mp4'].includes(current.type)) host.append(button('兼容播放', () => void startCompatibility(current)));
    void recoverPlayback(current);
  }
}

async function readPlayerPreferences(key) {
  const row = await api(`/api/player/preferences?${new URLSearchParams({ key, scope: '1' })}`);
  // An older NAS returns the compiled defaults without an updated timestamp
  // when the film has never been saved. Check the household record in that case.
  if (key !== householdKey && row.key === key && !row.scope && !row.updated) {
    const defaults = await readPlayerPreferences(householdKey);
    if (defaults.updated) return { ...defaults, key, updated: undefined, skipAds: false, adRanges: [] };
  }
  return row;
}

function playbackPreferences(data) {
  return data.preferencesPromise ||= readPlayerPreferences(data.key).catch(error => {
    console.warn('播放偏好读取失败', error.message);
    return defaultPreferences;
  });
}

function normalizePreferences(value = {}) {
  const adRanges = (Array.isArray(value.adRanges) ? value.adRanges : []).filter(range => range && typeof range.scope === 'string' && range.scope.length <= 4096 && Number.isFinite(range.start) && Number.isFinite(range.end) && range.start >= 0 && range.end <= 86400 && range.end > range.start && range.end - range.start <= 600).slice(0, 20).map(range => ({ scope: range.scope, start: range.start, end: range.end }));
  return { introSeconds: Math.max(0, Math.min(600, Number(value.introSeconds) || 0)), outroSeconds: Math.max(0, Math.min(600, Number(value.outroSeconds) || 0)), autoNext: value.autoNext !== false, speed: Number.isFinite(value.speed) && value.speed >= 0.5 && value.speed <= 3 ? value.speed : 1, danmakuEnabled: value.danmakuEnabled !== false, danmakuRows: Number.isInteger(value.danmakuRows) && value.danmakuRows >= 1 && value.danmakuRows <= 10 ? value.danmakuRows : 1, skipAds: value.skipAds === true, adRanges };
}

function savePlayerPreferences(current, adChanges) {
  const before = { ...current.preferences };
  if (adChanges) Object.assign(current.preferences, normalizePreferences(adChanges));
  const snapshot = { ...current.preferences };
  const pending = (current.preferencesQueue || Promise.resolve()).catch(() => {}).then(() => api('/api/player/preferences', {
    method: 'PUT', body: { key: current.detail.key, ...snapshot, adsOnly: Boolean(adChanges) },
  })).catch(error => {
    if (adChanges && current.preferencesQueue === pending) {
      for (const key of Object.keys(snapshot)) if (current.preferences[key] === snapshot[key]) current.preferences[key] = before[key];
    }
    throw error;
  });
  current.preferencesQueue = pending; current.detail.preferencesPromise = pending.then(() => ({ ...current.preferences }), () => ({ ...current.preferences }));
  return pending;
}

function adScope(current) { return current.quarkAsset ? JSON.stringify(['quark', current.quarkAsset, current.quarkVersion, current.episodeName]) : JSON.stringify([current.detail.source, String(current.detail.id), current.detail.lines[current.line]?.name || '', current.episodeName]); }

async function loadAdMarkers(current) {
  if (player !== current || !current.catalog || current.quarkAsset || !current.preferences.skipAds || (current.originalType || current.type) !== 'hls' || current.adMetadataLoaded || current.adMetadataLoading) return;
  const version = current.adVersion = (current.adVersion || 0) + 1, scope = adScope(current);
  current.adMetadataLoading = true;
  try {
    const data = await api(`/api/ads?${new URLSearchParams(playbackSelection(current.detail, current.line, current.episode))}`);
    if (player !== current || version !== current.adVersion || !current.preferences.skipAds || adScope(current) !== scope) return;
    current.adMetadataLoaded = true;
    current.markedAdRanges = (data.supported && Array.isArray(data.ranges) ? data.ranges : []).filter(range => Number.isFinite(range.start) && Number.isFinite(range.end) && range.start >= 0 && range.end > range.start && range.end <= 86400 && range.end - range.start <= 600);
    current.adFeedback.textContent = current.markedAdRanges.length ? `已识别 ${current.markedAdRanges.length} 段清单中明确标记的广告。` : data.reason || '当前清单没有可可靠定位的广告标记，可手动标记时段。';
  } catch (error) { if (player === current && version === current.adVersion) current.adFeedback.textContent = `广告标记暂时不可用，继续正常播放：${error.message}`; }
  finally { if (version === current.adVersion) current.adMetadataLoading = false; }
}

function skipMarkedAd(current) {
  if (!current.catalog || !current.preferences.skipAds || current.video.paused || current.video.seeking || current.transcodeLoading || current.transcodePromise || current.adSkipping) return false;
  const position = playPosition(current), duration = playDuration(current);
  const ranges = [...current.preferences.adRanges.filter(range => range.scope === adScope(current)), ...(current.markedAdRanges || [])];
  const range = ranges.find(range => position >= range.start && position < range.end - 0.1);
  if (!range || !duration && !current.transcoded) return false;
  const end = duration ? Math.min(range.end, Math.max(0, duration - (current.transcoded ? 1 : 0.1))) : range.end;
  if (end <= position + 0.1) return false;
  current.adSkipping = true;
  current.adFeedback.textContent = `已跳过广告时段 ${formatTime(range.start)}–${formatTime(range.end)}。`;
  seekVideo(current, end - position);
  if (!current.transcoded) current.adSkipping = false;
  else void current.transcodePromise?.then(() => { current.adSkipping = false; }, error => { current.adSkipping = false; console.warn('广告时段跳转失败', error.message); });
  return true;
}

function playerAds(current, host) {
  const panel = node('details', undefined, 'player-ads'); panel.append(node('summary', '本集广告时段'));
  panel.append(node('p', '标记当前版本的广告时段后自动跳过；其他来源、线路和剧集不会共用这些时段。画面内的台标或文字无法靠播放器单独无损移除。', 'muted'));
  const prefs = current.preferences, label = node('label', '自动跳过已标记广告', 'player-option');
  const toggle = node('input'); toggle.type = 'checkbox'; toggle.checked = prefs.skipAds; toggle.setAttribute('aria-label', '自动跳过已标记广告'); label.prepend(toggle); panel.append(label); current.adToggle = toggle;
  const form = node('div', undefined, 'ad-range-form');
  const inputs = {};
  for (const [key, title] of [['start', '广告开始（原片秒）'], ['end', '广告结束（原片秒）']]) {
    const field = node('label', title); const input = node('input'); input.type = 'number'; input.min = '0'; input.max = '86400'; input.step = '0.1'; input.setAttribute('aria-label', title); field.append(input); form.append(field); inputs[key] = input;
    form.append(button(key === 'start' ? '标记开始' : '标记结束', () => { input.value = String(Math.round(playPosition(current) * 10) / 10); }, 'button small'));
  }
  const list = node('div', undefined, 'ad-range-list'), feedback = node('p', undefined, 'muted'); feedback.setAttribute('aria-live', 'polite'); current.adFeedback = feedback;
  function draw() {
    list.replaceChildren();
    for (const [index, range] of prefs.adRanges.entries()) {
      if (range.scope !== adScope(current)) continue;
      const row = node('div', undefined, 'ad-range-row'); row.append(node('span', `${formatTime(range.start)}–${formatTime(range.end)}`));
      const remove = button('删除', async () => { await persist({ ...prefs, adRanges: prefs.adRanges.filter((_value, position) => position !== index) }); }, 'button subtle small'); remove.setAttribute('aria-label', `删除广告时段 ${formatTime(range.start)}–${formatTime(range.end)}`); row.append(remove); list.append(row);
    }
    if (!list.childElementCount) list.append(node('p', '本集当前线路尚未保存广告时段。', 'muted'));
  }
  async function persist(next) {
    if (player !== current) return;
    const version = current.adSaveVersion = (current.adSaveVersion || 0) + 1;
    save.disabled = true;
    try {
      await savePlayerPreferences(current, next);
      if (player !== current || version !== current.adSaveVersion) return;
      toggle.checked = prefs.skipAds; draw(); void loadAdMarkers(current); notify('本影片广告设置已保存');
    } catch (error) { if (player === current && version === current.adSaveVersion) notify(`广告设置未保存：${error.message}`, true); }
    finally { if (player === current && version === current.adSaveVersion) save.disabled = false; }
  }
  const save = button('保存时段并跳过', async () => {
    if (player !== current) return;
    if (Object.values(inputs).some(input => input.value === '' || !input.reportValidity())) return notify('请先填写或标记广告开始和结束时间。', true);
    const start = Number(inputs.start.value), end = Number(inputs.end.value);
    if (end <= start || end - start > 600) return notify('结束时间必须晚于开始时间，每段广告最多 600 秒。', true);
    if (prefs.adRanges.length >= 20) return notify('本影片最多保存 20 个广告时段，请先删除已有时段。', true);
    await persist({ ...prefs, skipAds: true, adRanges: [...prefs.adRanges, { scope: adScope(current), start, end }] });
  }, 'button small'); form.append(save);
  toggle.addEventListener('change', () => {
    prefs.skipAds = toggle.checked;
    if (!toggle.checked) { current.adVersion = (current.adVersion || 0) + 1; current.adMetadataLoaded = false; current.adMetadataLoading = false; current.markedAdRanges = []; }
    else void loadAdMarkers(current);
    void persist({ ...prefs });
  });
  draw(); panel.append(form, list, feedback); host.insertBefore(panel, current.note); void loadAdMarkers(current);
}

function seekVideo(current, seconds) {
  if (player !== current || !current.video || current.live) return;
  const duration = playDuration(current);
  const position = Math.max(0, (current.seekPreview?.position ?? playPosition(current)) + seconds);
  if (current.transcoded) { void startCompatibility(current, duration ? Math.min(duration - 1, position) : position); return; }
  if (!duration) return;
  current.video.currentTime = Math.min(duration, position);
}

function playerPreferences(current, host) {
  const prefs = current.preferences;
  const panel = node('div', undefined, 'player-preferences');
  const saveDanmaku = () => {
    void savePlayerPreferences(current).catch(error => { if (player === current) notify(`弹幕设置未保存：${error.message}`, true); });
  };
  const numbers = {};
  for (const [key, title] of [['introSeconds', '跳过片头（秒）'], ['outroSeconds', '跳过片尾（秒）']]) {
    const label = node('label', title); const input = node('input'); input.type = 'number'; input.min = '0'; input.max = '600'; input.step = '1'; input.value = prefs[key]; input.setAttribute('aria-label', title); label.append(input); panel.append(label); numbers[key] = input;
    input.addEventListener('input', () => { if (input.validity.valid && input.value !== '') prefs[key] = Number(input.value); });
  }
  for (const [key, title] of [['autoNext', '自动下一集'], ['danmakuEnabled', '显示弹幕']]) {
    const label = node('label', title, 'player-option'); const input = node('input'); input.type = 'checkbox'; input.checked = prefs[key]; input.setAttribute('aria-label', title); label.prepend(input); panel.append(label);
    input.addEventListener('change', () => {
      prefs[key] = input.checked;
      if (key === 'danmakuEnabled') {
        if (!input.checked) { clearDanmaku(current); clearInterval(current.danmakuTimer); current.danmakuTimer = null; if (current.danmakuStatus) current.danmakuStatus.textContent = '弹幕已关闭。'; }
        else { void loadDanmaku(current); startDanmakuSync(current); }
        if (current.danmakuForm) current.danmakuForm.hidden = !input.checked;
        saveDanmaku();
      }
    });
  }
  const rowsLabel = node('label', '弹幕行数'), rows = node('select'); rows.setAttribute('aria-label', '弹幕行数');
  for (let count = 1; count <= 10; count++) { const option = node('option', `${count} 行`); option.value = String(count); rows.append(option); }
  rows.value = String(prefs.danmakuRows); rowsLabel.append(rows); panel.append(rowsLabel);
  rows.addEventListener('change', () => { prefs.danmakuRows = Number(rows.value); clearDanmaku(current); saveDanmaku(); });
  const save = button('保存播放偏好', async () => {
    if (player !== current) return;
    for (const input of Object.values(numbers)) if (!input.reportValidity() || input.value === '') return;
    save.disabled = true;
    try {
      await savePlayerPreferences(current);
      if (player !== current) return;
      notify('本影片播放偏好已保存');
    } catch (error) { if (player === current) notify(`偏好未保存：${error.message}`, true); }
    finally { if (player === current) save.disabled = false; }
  }, 'button small');
  panel.append(save, node('small', '片头片尾默认不跳过；片尾跳过仅在自动下一集开启时生效。', 'muted')); host.insertBefore(panel, current.note);
}

function clearDanmaku(current) {
  for (const text of current.danmaku?.active.keys() || []) clearTimeout(text.cleanupTimer);
  current.overlay?.replaceChildren(); current.danmaku?.active.clear();
}

function resetDanmaku(current) {
  if (!current.danmaku) return;
  clearDanmaku(current); current.danmaku.shown.clear();
  const index = current.danmaku.comments.findIndex(comment => comment.time >= playPosition(current) - 0.25);
  current.danmaku.cursor = index < 0 ? current.danmaku.comments.length : index;
}

function drawDanmaku(current) {
  if (player !== current || !current.preferences?.danmakuEnabled || current.video.paused || !current.danmaku) return;
  const state = current.danmaku, time = playPosition(current);
  while (state.cursor < state.comments.length && state.comments[state.cursor].time <= time) {
    const comment = state.comments[state.cursor++];
    if (comment.time < time - 1 || state.shown.has(comment.id) || state.active.size >= 12) continue;
    const lanes = Math.max(1, Math.min(current.preferences.danmakuRows, Math.floor((current.overlay.clientHeight - 48) / 24)));
    const lane = Array.from({ length: lanes }, (_value, index) => index).find(index => ![...state.active.values()].includes(index));
    if (lane === undefined) continue;
    const text = node('span', comment.text, 'danmaku-comment'); text.style.top = `${8 + lane * 24}px`;
    if (/^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(comment.color || '')) text.style.color = comment.color;
    current.overlay.append(text); text.style.setProperty('--distance', `${-(current.overlay.clientWidth + text.scrollWidth + 20)}px`);
    state.active.set(text, lane); state.shown.add(comment.id);
    const remove = () => { clearTimeout(text.cleanupTimer); state.active.delete(text); text.remove(); };
    text.cleanupTimer = setTimeout(remove, 8500); text.addEventListener('animationend', remove, { once: true });
  }
}

function startDanmakuSync(current) {
  if (current.danmakuTimer || player !== current || current.video.paused || !current.preferences?.danmakuEnabled) return;
  current.danmakuTimer = setInterval(() => { if (player === current && !current.video.paused) void loadDanmaku(current); }, 20000);
}

async function loadDanmaku(current) {
  if (player !== current || !current.preferences?.danmakuEnabled || !current.danmaku) return;
  if (current.danmaku.loading) return current.danmaku.loading;
  current.danmaku.loading = (async () => {
    try {
      const aliases = (Array.isArray(current.detail.aliases) ? current.detail.aliases : []).filter(value => typeof value === 'string').slice(0, 3);
      const result = await api(`/api/danmaku?${new URLSearchParams({ key: current.detail.key, episode: current.episodeName, title: current.detail.title || '', year: String(current.detail.year || ''), type: current.detail.type || '', episodeName: current.episodeName || '', aliases: JSON.stringify(aliases) })}`);
      if (player !== current || !current.preferences.danmakuEnabled) return;
      current.danmaku.comments = (result.comments || []).filter(comment => typeof comment.text === 'string' && Number.isFinite(comment.time) && comment.time >= 0).map(comment => ({ ...comment, id: String(comment.id), text: comment.text.slice(0, 200) })).sort((first, second) => first.time - second.time);
      const index = current.danmaku.comments.findIndex(comment => comment.time >= playPosition(current) - 1);
      current.danmaku.cursor = index < 0 ? current.danmaku.comments.length : index;
      const sources = (Array.isArray(result.sources) ? result.sources : []).filter(source => typeof source.platform === 'string' && Number.isSafeInteger(source.count) && source.count > 0);
      const feedback = sources.length ? [`已加载弹幕：${sources.map(source => `${source.platform} ${source.count} 条`).join('、')}`] : [];
      feedback.push(...(result.errors || []).map(error => typeof error === 'string' ? error : error.error || error.message || '弹幕来源暂不可用'));
      if (!feedback.length) feedback.push('暂未取得本集外部弹幕，可展开下方绑定面板手动选择；家庭弹幕仍可使用。');
      current.danmakuStatus.textContent = feedback.join('；'); drawDanmaku(current);
    } catch (error) { if (player === current) current.danmakuStatus.textContent = `弹幕暂时不可用：${error.message}`; }
    finally { current.danmaku.loading = null; }
  })();
  return current.danmaku.loading;
}

function mountDanmaku(current, surface, host) {
  current.overlay = node('div', undefined, 'danmaku-overlay'); current.overlay.setAttribute('aria-hidden', 'true'); surface.append(current.overlay);
  current.danmaku = { comments: [], cursor: 0, active: new Map(), shown: new Set(), loading: null };
  const form = node('form', undefined, 'danmaku-form'); current.danmakuForm = form; form.hidden = !current.preferences.danmakuEnabled;
  const input = node('input'); input.maxLength = 200; input.placeholder = '发一句家庭弹幕'; input.setAttribute('aria-label', '家庭弹幕'); input.autocomplete = 'off';
  const send = node('button', '发送弹幕', 'button small'); send.type = 'submit'; form.append(input, send);
  current.danmakuStatus = node('small', current.preferences.danmakuEnabled ? '正在自动匹配本集弹幕…' : '弹幕已关闭。', 'danmaku-status muted'); current.danmakuStatus.setAttribute('aria-live', 'polite'); host.insertBefore(form, current.note); host.insertBefore(current.danmakuStatus, current.note);
  form.addEventListener('submit', async event => {
    event.preventDefault(); const text = input.value.trim(); if (!text || player !== current || !current.preferences.danmakuEnabled) return;
    send.disabled = true;
    try {
      await api('/api/danmaku', { method: 'POST', body: { key: current.detail.key, episode: current.episodeName, time: playPosition(current), text } });
      if (player !== current) return;
      input.value = ''; await loadDanmaku(current);
    } catch (error) { if (player === current) current.danmakuStatus.textContent = `弹幕未发送：${error.message}`; }
    finally { if (player === current) send.disabled = false; }
  });
  current.video.addEventListener('seeking', () => resetDanmaku(current));
  mountDanmakuBinding(current, host);
  void loadDanmaku(current);
}

function mountDanmakuBinding(current, host) {
  const panel = node('details', undefined, 'danmaku-binding'); panel.append(node('summary', '绑定本集外部弹幕'));
  panel.append(node('p', '默认按片名和集数自动匹配多平台弹幕，可关闭“显示弹幕”。自动匹配不准确时，可绑定同一影片、同一集的官方 B 站 XML 或明确分 P 的视频链接；手动绑定优先。家庭弹幕只保存在此播放器服务中。', 'muted'));
  const form = node('form', undefined, 'binding-form');
  const url = node('input'); url.type = 'url'; url.placeholder = 'https://comment.bilibili.com/123.xml 或 B 站视频链接'; url.setAttribute('aria-label', '外部弹幕链接'); url.autocomplete = 'off';
  const label = node('label', '偏移（秒）'); const offset = node('input'); offset.type = 'number'; offset.min = '-600'; offset.max = '600'; offset.step = '0.1'; offset.value = '0'; offset.setAttribute('aria-label', '弹幕时间偏移（秒）'); label.append(offset);
  const save = node('button', '保存本集弹幕绑定', 'button small'); save.type = 'submit';
  const clear = button('清除本集弹幕绑定', () => void writeBinding(true), 'button subtle small');
  const status = node('p', undefined, 'binding-status muted'); form.append(url, label, save, clear); panel.append(form, status); host.insertBefore(panel, current.note);
  let edited = false; url.addEventListener('input', () => { edited = true; }); offset.addEventListener('input', () => { edited = true; });
  void api(`/api/danmaku/binding?${new URLSearchParams({ key: current.detail.key, episode: current.episodeName })}`).then(value => {
    if (player !== current || edited) return;
    url.value = value.url || ''; offset.value = Number.isFinite(value.offset) ? String(value.offset) : '0';
  }).catch(error => { if (player === current) status.textContent = `绑定读取失败：${error.message}`; });
  async function writeBinding(remove = false) {
    if (player !== current || !remove && (!form.reportValidity() || offset.value === '')) return;
    const value = remove ? '' : url.value.trim();
    if (value && !httpUrl(value)) { status.textContent = '请输入有效的官方 B 站链接。'; return; }
    save.disabled = true; clear.disabled = true; edited = true;
    try {
      const result = await api('/api/danmaku/binding', { method: 'PUT', body: { key: current.detail.key, episode: current.episodeName, url: value, offset: remove ? 0 : Number(offset.value) } });
      if (player !== current) return;
      url.value = result.url ?? value; offset.value = String(result.offset ?? (remove ? 0 : Number(offset.value)));
      status.textContent = remove ? '本集外部弹幕已清除。' : '本集外部弹幕绑定已保存。';
      await current.danmaku.loading;
      if (player !== current) return;
      resetDanmaku(current); await loadDanmaku(current);
    } catch (error) { if (player === current) status.textContent = `绑定未保存：${error.message}`; }
    finally { if (player === current) { save.disabled = false; clear.disabled = false; } }
  }
  form.addEventListener('submit', event => { event.preventDefault(); void writeBinding(); });
}

function parserUrl(parser, original) {
  return httpUrl(parser ? (parser.url.includes('{url}') ? parser.url.replaceAll('{url}', encodeURIComponent(original)) : parser.url + encodeURIComponent(original)) : original);
}

function tvPlayerBack() {
  if (tvMode && liveRemote?.back()) return true;
  const video = player?.video, frame = video?.closest('.player-frame');
  if (!tvMode || !frame) return false;
  const close = frame.querySelector('.player-subtitle-menu:not([hidden]) .subtitle-close');
  if (close) { close.click(); return true; }
  if (!frame.querySelector('.player-film-controls')?.contains(document.activeElement)) return false;
  video.focus({ preventScroll: true });
  player.hideTvControls();
  return true;
}

function tvPlayerKey(event, current, target) {
  const video = current?.video, frame = video?.closest('.player-frame');
  if (!frame) return false;
  const key = event.key, back = ['Escape', 'BrowserBack', 'GoBack'].includes(key);
  const consume = () => { event.preventDefault(); event.stopPropagation(); return true; };
  if (back) return tvPlayerBack() && consume();
  if (!/^Arrow/.test(key)) return false;
  const fullscreen = document.fullscreenElement === frame;
  if (!frame.contains(target) && !(fullscreen && target === document.body)) return false;
  const focus = element => {
    if (!element) return false;
    tvAim(element);
    return consume();
  };
  const menu = frame.querySelector('.player-subtitle-menu:not([hidden])');
  const adjacent = (controls, step) => {
    const index = controls.indexOf(target);
    return focus(controls[Math.max(0, Math.min(controls.length - 1, index + step))]) || consume();
  };
  if (menu) return adjacent(tvControls(menu), ['ArrowRight', 'ArrowDown'].includes(key) ? 1 : -1);
  // The video and controls overlap. Spatial navigation would often select the
  // seek bar or an unrelated item alongside the embedded player.
  const toolbar = frame.querySelector('.player-film-controls > .player-toolbar');
  if (!toolbar) return false;
  if (target === video || target === document.body || target === frame) {
    if (key === 'ArrowDown') return focus(tvControls(toolbar)[0]);
    if (target !== video) return focus(video);
    return fullscreen && key === 'ArrowUp' && consume();
  }
  if (target.matches('input[type="range"]')) {
    if (key === 'ArrowUp') return focus(video);
    if (key === 'ArrowDown') return focus(target.id === 'full-film-progress' ? tvControls(toolbar)[0] : toolbar.querySelector('.tv-mute'));
    const before = target.value;
    if (key === 'ArrowLeft') target.stepDown(); else target.stepUp();
    if (target.value !== before) {
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return consume();
  }
  if (!toolbar.contains(target)) return false;
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const controls = tvControls(toolbar);
    if (!fullscreen && key === 'ArrowRight' && target === controls[controls.length - 1]) {
      const panel = $('.episode-panel');
      if (panel && focus($('.line-tabs .selected,.live-category-tabs .selected', panel) || tvControls(panel)[0])) return true;
    }
    return adjacent(controls, key === 'ArrowRight' ? 1 : -1);
  }
  if (key === 'ArrowUp') {
    const ranges = tvControls(frame.querySelector('.player-clock'));
    return focus((target.matches('.tv-mute') ? ranges[ranges.length - 1] : ranges[0]) || video);
  }
  return focus(fullscreen ? video : tvControls($('#player-host')).find(el => !frame.contains(el)));
}

function mountPlayer(current, { muted, volume: initialVolume } = {}) {
  const host = $('#player-host'); if (!host) return;
  for (const child of [...host.children]) if (child !== current.liveFrame) child.remove();
  const surface = node('div', undefined, 'player-surface');
  const frame = current.liveFrame || node('div', undefined, 'player-frame');
  frame.replaceChildren(surface); frame.classList.remove('player-controls-idle');
  const toolbar = node('div', undefined, 'player-toolbar');
  const note = node('p', undefined, 'player-note'); current.note = note;
  if (!frame.isConnected) host.append(frame);
  host.append(toolbar, note);
  current.preferences ||= { ...defaultPreferences };
  if (current.type === 'page') {
    current.mode = 'parser';
    const frame = node('iframe'); frame.title = '第三方视频解析播放器'; frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-presentation'); frame.allow = 'fullscreen; autoplay; encrypted-media; picture-in-picture'; frame.referrerPolicy = 'no-referrer'; frame.allowFullscreen = true; current.frame = frame;
    const select = node('select'); select.setAttribute('aria-label', '解析线路');
    const original = node('option', '原始视频页'); original.value = ''; select.append(original);
    const parsers = config.parsers.filter(item => item.enabled !== false);
    for (const parser of parsers) { const option = node('option', parser.name); option.value = parser.id; select.append(option); }
    select.value = parsers.some(item => item.id === current.parser) ? current.parser : parsers[0]?.id || '';
    const open = externalLink('外部打开 ↗', current.url);
    const update = () => {
      const parser = parsers.find(item => item.id === select.value); const url = parserUrl(parser, current.url);
      if (!url) return notify('解析线路地址无效，请检查资源设置。', true);
      current.parser = parser?.id || ''; frame.src = url; open.href = url; void saveHistory(current);
    };
    select.addEventListener('change', update); toolbar.append(select, open); surface.append(frame);
    note.textContent = '第三方网页可能拒绝嵌入；黑屏或无法播放时请切换解析线路或外部打开。这里只保存链接历史，无法同步网页内进度。';
    update(); return;
  }
  const video = node('video'); video.controls = false; video.tabIndex = 0; video.playsInline = true; video.preload = 'metadata'; video.setAttribute('aria-label', `${current.detail.title} ${current.episodeName || ''}`); current.video = video; surface.append(video);
  if (muted !== undefined) video.muted = muted;
  if (initialVolume !== undefined) video.volume = initialVolume;
  const backward = button('−10 秒', () => seekVideo(current, -10)); backward.setAttribute('aria-label', '快退 10 秒'); backward.disabled = Boolean(current.live);
  const forward = button('+10 秒', () => seekVideo(current, 10)); forward.setAttribute('aria-label', '快进 10 秒'); forward.disabled = Boolean(current.live);
  const speed = node('select'); speed.setAttribute('aria-label', '播放速度');
  const rates = [...new Set([...playbackRates, current.preferences.speed])].sort((first, second) => first - second);
  for (const rate of rates) { const option = node('option', `${rate}×`); option.value = rate; speed.append(option); }
  speed.value = String(current.preferences.speed); video.playbackRate = current.preferences.speed;
  speed.disabled = Boolean(current.live);
  speed.addEventListener('change', () => {
    const position = current.seekPreview?.position ?? playPosition(current); current.preferences.speed = Number(speed.value); video.playbackRate = current.preferences.speed;
    if (current.transcoded && !playbackPaused(current)) void startCompatibility(current, position);
  });
  const full = button('全屏', async () => {
    try { if (document.fullscreenElement) await document.exitFullscreen(); else if (frame.requestFullscreen) await frame.requestFullscreen(); else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen(); else notify('当前浏览器不支持全屏。'); }
    catch (error) {
      if (player !== current) return;
      current.showFilmControls?.();
      current.updateClock?.();
      notify(current.transcoded && !document.fullscreenElement ? '浏览器未进入全屏。请确认播放窗口已激活，再点击“全屏”。' : error.message, true);
    }
  });
  const qualityBar = node('div', undefined, 'player-toolbar player-quality-controls'); qualityBar.style.padding = '0'; qualityBar.style.minWidth = '0';
  const playbackMode = node('span', undefined, 'playback-mode'); playbackMode.setAttribute('aria-label', '当前播放方式'); playbackMode.setAttribute('aria-live', 'polite');
  const qualitySelect = node('select'); qualitySelect.setAttribute('aria-label', '播放画质'); qualitySelect.hidden = true; qualitySelect.style.maxWidth = '100%'; qualitySelect.style.minWidth = '0';
  const automaticQuality = node('option', '自动画质'); automaticQuality.value = '-1'; qualitySelect.append(automaticQuality); current.qualitySelect = qualitySelect;
  qualitySelect.addEventListener('change', () => {
    if (player !== current) return;
    if (current.transcoded) {
      const height = Number(qualitySelect.value.replace('transcode-', '')); if (![720, 1080, 2160].includes(height)) return;
      const switching = height !== (current.transcodeQuality || 720);
      current.transcodeQuality = height; refreshPlaybackQuality(current);
      if (playbackPaused(current)) return;
      const position = playPosition(current);
      // Release the previous reader before the cloud source is inspected for the next resolution.
      if (switching && current.quarkAsset && current.transcodeId) pauseCompatibility(current, { id: current.transcodeId, position });
      void startCompatibility(current, position);
      return;
    }
    if (current.quarkQualities?.length) {
      const id = qualitySelect.value, option = id === '-1' ? current.quarkDefault : current.quarkQualities.find(option => option.id === id);
      if (option) void switchOfficialQuality(current, option, id); return;
    }
    const level = Number(qualitySelect.value); if (hls && (level === -1 || Number.isInteger(level) && level >= 0 && level < hls.levels.length)) hls.currentLevel = level;
  });
  current.updatePlaybackMode = () => {
    if (player !== current) return;
    const phase = current.transcodeLoading && current.transcodeResumeCancelled ? 'paused' : current.compatibilityPhase;
    const status = { preparing: '正在准备兼容播放', retrying: '正在重试兼容播放', failed: '兼容播放未启动', interrupted: isFullscreen() ? '兼容播放中断，点击播放重试' : '兼容播放中断', paused: '兼容播放已暂停' }[phase];
    const dimensions = !status && (!current.transcoded || current.transcodeReady) && video.videoWidth > 0 && video.videoHeight > 0 ? ` · ${video.videoWidth}×${video.videoHeight}` : '';
    const label = status || `${current.transcoded ? dimensions ? compatibilityLabel(current) : '兼容转码播放' : current.quarkAsset ? '夸克官方播放' : '直接播放'}${dimensions}`;
    if (playbackMode.textContent !== label) playbackMode.textContent = label;
  };
  qualityBar.append(playbackMode, qualitySelect);
  if (current.catalog || current.live) {
    current.compatibilityButton = button(current.transcoded ? '重新兼容播放' : '兼容播放', () => {
      void startCompatibility(current);
    });
    current.compatibilityButton.title = '原始线路无法解码或有画面无声音时，通过服务器转换为兼容格式'; toolbar.append(current.compatibilityButton);
  }
  if (current.quarkAsset) toolbar.append(button('重试夸克播放', () => void playQuark(current, current.quarkAsset)), button(current.quarkOnly ? '返回夸克资源' : '返回原线路', () => returnFromQuark(current)));
  if (current.catalog) {
    if (!current.quarkOnly) { const next = button('下一集 →', () => void nextEpisode(current)); next.disabled = !current.detail.lines[current.line]?.episodes[current.episode + 1]; toolbar.append(next); }
    if (!tvMode) playerPreferences(current, host);
    playerAds(current, host); mountDanmaku(current, surface, host);
  }
  if (current.proxyUrl && !current.managed && !current.programFeed) {
    const proxy = button(current.usedProxy ? '切回直连' : '兼容转发', () => {
      if (current.transcoded) return;
      current.request = ++playVersion; current.flow = { tried: new Set([current.live ? current.line : current.detail.source]) }; current.failed = false; current.recovering = false;
      current.position = current.live ? 0 : playPosition(current); current.usedProxy = !current.usedProxy;
      if (current.live) current.liveAlternateTried = true;
      proxy.textContent = current.usedProxy ? '切回直连' : '兼容转发'; proxy.classList.toggle('selected', current.usedProxy); loadMedia(current);
    }); proxy.title = '跨域或直连失败时，尝试服务器受限转发'; current.proxyButton = proxy; toolbar.append(proxy);
    proxy.classList.toggle('selected', Boolean(current.usedProxy));
  }
  if (!current.managed) toolbar.append(externalLink('原链接 ↗', current.quarkAsset ? current.quarkUrl : current.originalUrl || current.url));
  const clock = node('div', undefined, 'player-clock');
  const clockText = node('span'); clockText.id = 'full-film-time'; const timeline = node('input'); timeline.id = 'full-film-progress'; timeline.type = 'range'; timeline.min = '0'; timeline.step = '1'; timeline.setAttribute('aria-label', '原片进度');
  const timelineTrack = node('div', undefined, 'player-timeline'), seekBadge = node('span', undefined, 'player-seek-preview'); seekBadge.id = 'full-film-preview'; seekBadge.hidden = true; seekBadge.setAttribute('aria-hidden', 'true');
  timelineTrack.append(timeline, seekBadge); clock.append(clockText, timelineTrack); host.insertBefore(clock, current.note);
  const filmControls = node('div', undefined, 'player-film-controls'); filmControls.id = 'full-film-controls'; filmControls.setAttribute('aria-label', '影片播放控制'); filmControls.hidden = true; frame.append(filmControls);
  const transport = node('div', undefined, 'player-toolbar');
  const togglePlayback = () => { if (player !== current) return; if (playbackPaused(current)) resumeVideo(current); else pauseVideo(current); };
  const actionFeedback = node('span', undefined, 'player-action-feedback'); actionFeedback.hidden = true; actionFeedback.setAttribute('role', 'img'); surface.append(actionFeedback);
  const play = button('播放', togglePlayback);
  const mute = button('静音', () => { video.muted = !video.muted; });
  const volumeLabel = node('label', '音量'); const volume = node('input'); volume.type = 'range'; volume.min = '0'; volume.max = '1'; volume.step = '0.05'; volume.value = String(video.volume); volume.setAttribute('aria-label', '音量'); volumeLabel.append(volume);
  volume.addEventListener('input', () => { video.volume = Number(volume.value); if (video.volume > 0) video.muted = false; });
  if (current.live) {
    current.liveFull = full; current.livePlay = play;
    if (document.fullscreenElement === frame) full.textContent = '退出全屏';
    transport.append(play);
    if (!tvMode) transport.append(backward, forward, speed);
    transport.append(button('频道', () => liveRemote.open('channels')), button('线路', () => liveRemote.open('lines')), mute, volumeLabel, qualityBar);
  } else transport.append(play, backward, forward, speed, mute, volumeLabel, qualityBar);
  filmControls.append(transport);
  if (!current.live) mountSubtitles(current, filmControls, current.quarkAsset, transport);
  transport.append(full);
  if (tvMode) {
    const status = node('div', undefined, 'tv-player-status');
    const hint = node('span', undefined, 'tv-player-hint');
    status.append(playbackMode, node('span', current.live ? '↑ ↓ 换台　确定 频道　← 分类　→ 线路和全屏' : '确定 播放 / 暂停　← → 快退 / 快进 10 秒　↓ 控制栏', 'tv-player-hint'), hint);
    filmControls.addEventListener('focusin', ({ target }) => {
      if (target === volume || target === timeline) hint.textContent = '← → 调整　↑ 回到画面　↓ 控制栏';
      else if (target.matches('select')) hint.textContent = '确定 展开列表　← → 切换功能　↑ 进度';
      else hint.textContent = target === mute ? '↑ 调音量　确定 切换静音　返回 回到画面' : '← → 切换功能　确定 选择　返回 回到画面';
    });
    filmControls.insertBefore(status, transport);
    clock.append(volumeLabel);
    backward.classList.add('tv-skip'); forward.classList.add('tv-skip'); mute.classList.add('tv-mute');
    if (!current.live) transport.append(speed, mute, backward, forward);
  }
  for (const event of ['loadedmetadata', 'loadeddata', 'resize']) video.addEventListener(event, current.updatePlaybackMode);
  const updateTransport = () => {
    play.textContent = playbackPaused(current) ? '播放' : '暂停';
    mute.textContent = video.muted ? '取消静音' : '静音'; volume.value = String(video.volume);
  };
  for (const event of ['play', 'pause', 'volumechange']) video.addEventListener(event, updateTransport);
  let pendingTimelinePosition, controlsTimer, feedbackTimer, controlsPointer = null, pointerInside = null, controlsHovered = false, keyboardControls = false, controlsBuffering = false, controlsLoading = false;
  const controlEvents = new AbortController(), controlOptions = { signal: controlEvents.signal };
  function isFullscreen() { return document.fullscreenElement === frame; }
  const canHideControls = () => {
    if (controlsPointer !== null || keyboardControls && filmControls.contains(document.activeElement) ||
        tvQuarkPicker && frame.contains(tvQuarkPicker.trigger) ||
        current.subtitlePanel && !current.subtitlePanel.hidden || video.ended || video.error || current.transcodeLoading || current.failed) return false;
    // Fullscreen follows mouse activity even when the cursor rests on a button.
    return isFullscreen() || !playbackPaused(current) && !controlsBuffering && !controlsHovered;
  };
  const hideControls = () => {
    clearTimeout(controlsTimer); controlsTimer = undefined;
    if (player !== current || !canHideControls()) return;
    if (filmControls.contains(document.activeElement)) video.focus({ preventScroll: true });
    clearTimeout(controlsTimer);
    frame.classList.add('player-controls-idle');
  };
  const scheduleControls = () => {
    clearTimeout(controlsTimer);
    controlsTimer = player === current && canHideControls() ? setTimeout(hideControls, 3000) : undefined;
  };
  // Back on a TV is an explicit dismissal, including while paused. A delayed
  // media event or pointerenter from the layout change must not reopen it.
  let tvDismissed = false;
  const showControls = (keyboard = keyboardControls, wake = false) => {
    if (player !== current || tvDismissed && !wake) return;
    tvDismissed = false;
    keyboardControls = keyboard;
    frame.classList.remove('player-controls-idle');
    scheduleControls();
  };
  const refreshControls = () => { if (!isFullscreen() && pointerInside === false && !keyboardControls && canHideControls()) hideControls(); else showControls(); };
  const releaseControls = event => {
    if (controlsPointer !== event.pointerId) return;
    controlsPointer = null; showControls(false);
  };
  let lastPointerX, lastPointerY, touchWakeOnly = false;
  const pointerActivity = event => {
    const fullscreen = isFullscreen();
    // A layout change can retarget a stationary pointer after the controls disappear.
    const entering = event.type === 'pointerenter' || event.type === 'mouseenter';
    if (entering && tvDismissed) return;
    // Touch enters immediately before pointerdown. Keep the idle state until
    // then so a tap intended to reveal the toolbar doesn't pause playback.
    if (entering && event.pointerType === 'touch' || event.type.startsWith('mouse') && event.sourceCapabilities?.firesTouchEvents) return;
    // Pointer events carry fractional pixels while matching mouse events use integers.
    const x = Math.floor(event.clientX), y = Math.floor(event.clientY);
    if (fullscreen && entering && event.target !== frame && pointerInside &&
        lastPointerX === x && lastPointerY === y) return;
    lastPointerX = x;
    lastPointerY = y;
    pointerInside = true;
    controlsHovered = !fullscreen && event.pointerType !== 'touch' && filmControls.contains(event.target);
    showControls(false, true);
  };
  const onPointerMove = event => {
    if (isFullscreen()) {
      // At fractional zoom the right/bottom pixel can round to the viewport size.
      if (event.clientX < 0 || event.clientY < 0 || event.clientX > innerWidth || event.clientY > innerHeight) return;
      // Native dropdowns can consume the pointerup that ended an interaction.
      if (event.buttons === 0 && event.pointerType !== 'touch') controlsPointer = null;
    } else if (!(event.target instanceof Node) || !frame.contains(event.target)) return;
    pointerActivity(event);
  };
  // WebView 66/74 ignores the signal option on DOM listeners.
  function listenWindow(event, handler, capture = false) {
    window.addEventListener(event, handler, { ...controlOptions, capture });
    controlEvents.signal.addEventListener('abort', () => window.removeEventListener(event, handler, capture), { once: true });
  }
  for (const event of ['pointermove', 'mousemove']) listenWindow(event, onPointerMove, true);
  for (const event of ['pointerenter', 'mouseenter']) frame.addEventListener(event, pointerActivity, { ...controlOptions, capture: true });
  frame.addEventListener('focus', () => showControls(), controlOptions);
  listenWindow('focus', () => showControls());
  for (const event of ['pointerleave', 'mouseleave']) frame.addEventListener(event, e => {
    if (e.pointerType === 'touch' || e.sourceCapabilities?.firesTouchEvents) return;
    pointerInside = false; controlsHovered = false;
    // Fullscreen browser UI can take the pointer immediately after a move.
    // Keep the existing idle deadline instead of undoing that move.
    if (!isFullscreen()) hideControls();
  }, controlOptions);
  filmControls.addEventListener('pointerleave', () => {
    if (isFullscreen()) return;
    controlsHovered = false; scheduleControls();
  }, controlOptions);
  frame.addEventListener('pointerdown', event => {
    touchWakeOnly = event.pointerType === 'touch' && surface.contains(event.target) && frame.classList.contains('player-controls-idle');
    // Revealing the toolbar before Chrome dispatches the tap can redirect it
    // to the newly visible seek bar or button under the finger.
    if (touchWakeOnly) return;
    if (filmControls.contains(event.target) && !(isFullscreen() && event.target.closest('select'))) controlsPointer = event.pointerId;
    pointerActivity(event);
  }, controlOptions);
  frame.addEventListener('click', event => {
    if (event.button !== 0 || !(event.target instanceof Element) || event.target.closest('button,a,input,select,textarea,label,summary,.player-subtitles,.live-menu,[role=button],[role=slider]')) return;
    // Keep the desktop gradient clickable, but allow a finger to miss a
    // nearby control without toggling playback.
    if ((event.pointerType === 'touch' || event.sourceCapabilities?.firesTouchEvents) && filmControls.contains(event.target)) return;
    if (touchWakeOnly) { touchWakeOnly = false; pointerInside = true; controlsHovered = false; showControls(false, true); return; }
    if (isFullscreen() && event.target === surface) video.focus({ preventScroll: true });
    const resume = playbackPaused(current);
    togglePlayback(); showControls(false);
    clearTimeout(feedbackTimer); actionFeedback.dataset.action = resume ? 'play' : 'pause'; actionFeedback.textContent = resume ? '▶' : 'Ⅱ'; actionFeedback.setAttribute('aria-label', resume ? '继续播放' : '暂停播放'); actionFeedback.hidden = false;
    feedbackTimer = setTimeout(() => { actionFeedback.hidden = true; }, 800);
  }, controlOptions);
  for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) listenWindow(event, releaseControls);
  listenWindow('blur', () => {
    pointerInside = false; controlsPointer = null; controlsHovered = false; keyboardControls = false;
    if (!isFullscreen()) hideControls();
    else if (!frame.classList.contains('player-controls-idle')) scheduleControls();
  });
  filmControls.addEventListener('focusin', () => showControls(undefined, true), controlOptions);
  filmControls.addEventListener('focusout', scheduleControls, controlOptions);
  filmControls.addEventListener('click', event => {
    const remote = tvMode && event.detail === 0;
    if (remote && event.target === play) video.focus({ preventScroll: true });
    showControls(remote);
  }, controlOptions);
  frame.addEventListener('fullscreenchange', () => {
    full.textContent = isFullscreen() ? '退出全屏' : '全屏';
    if (tvMode && isFullscreen() && [full, frame, document.body].includes(document.activeElement)) video.focus({ preventScroll: true });
    current.updatePlaybackMode();
    current.alignSubtitleMenu?.();
    controlsHovered = false; controlsPointer = null; showControls(undefined, true);
  }, controlOptions);
  for (const event of ['play', 'pause', 'playing', 'canplay', 'waiting', 'loadstart', 'ended', 'error']) video.addEventListener(event, () => {
    if (event === 'waiting' || event === 'loadstart') controlsBuffering = true;
    else if (event === 'playing' || event === 'canplay' || event === 'ended' || event === 'error') controlsBuffering = false;
    // A live decoder restart can leave the error toolbar visible with no timer.
    // Resume hiding only when playback returns, preserving any active deadline.
    if (event === 'playing' && tvMode && current.live && isFullscreen() && controlsTimer === undefined &&
        !frame.classList.contains('player-controls-idle')) scheduleControls();
    // Late pause/play and buffering events aren't mouse activity. User actions
    // already wake the controls, including keyboard and remote shortcuts.
    if (isFullscreen() && event !== 'ended' && event !== 'error') return;
    if (event === 'ended' || event === 'error') tvDismissed = false;
    refreshControls();
  }, controlOptions);
  current.showFilmControls = keyboard => showControls(keyboard, true);
  if (tvMode) current.hideTvControls = () => {
    tvDismissed = true;
    clearTimeout(controlsTimer);
    frame.classList.add('player-controls-idle');
  };
  current.clearFilmControls = () => { clearTimeout(controlsTimer); clearTimeout(feedbackTimer); controlEvents.abort(); };
  const updateClock = () => {
    if (player !== current) return;
    if (current.seekPreview && !current.transcodeLoading && current.transcodeReady && hasVideoFrame(video) && current.startPosition === current.seekPreview.position) delete current.seekPreview;
    const duration = playDuration(current), position = playPosition(current), preview = pendingTimelinePosition ?? current.seekPreview?.position;
    const shownPosition = preview ?? position;
    const previousControls = current.fullFilmControls;
    current.fullFilmControls = true;
    clockText.textContent = `${formatTime(position)}${duration ? ` / ${formatTime(duration)}` : current.transcoded ? ' / 总时长未知' : ''}`;
    clockText.style.minWidth = duration ? `${formatTime(duration).length * 2 + 3}ch` : '';
    seekBadge.hidden = preview === undefined || current.live || !duration;
    seekBadge.textContent = preview !== undefined ? `跳转至 ${formatTime(shownPosition)}` : '';
    timelineTrack.style.setProperty('--seek-position', `${duration ? Math.max(0, Math.min(1, shownPosition / duration)) * 100 : 0}%`);
    filmControls.hidden = false;
    if (clock.parentNode !== filmControls) {
      filmControls.insertBefore(clock, transport); current.alignSubtitleMenu?.();
    }
    qualitySelect.disabled = Boolean(current.transcodeLoading);
    current.updatePlaybackMode?.();
    updateTransport();
    timelineTrack.hidden = timeline.hidden = current.live || !duration; timeline.disabled = Boolean(current.transcodeLoading);
    if (pendingTimelinePosition === undefined) { timeline.max = String(duration); timeline.value = String(shownPosition); }
    timeline.setAttribute('aria-valuetext', `${preview !== undefined ? '跳转至 ' : ''}${formatTime(shownPosition)} / ${formatTime(duration)}`);
    // Progress updates must not restart the controls' idle timer.
    if (previousControls !== current.fullFilmControls || controlsLoading !== Boolean(current.transcodeLoading)) {
      controlsLoading = Boolean(current.transcodeLoading); refreshControls();
    }
  };
  timeline.addEventListener('input', () => { if (player !== current) return; pendingTimelinePosition = Math.max(0, Math.min(playDuration(current), Number(timeline.value) || 0)); updateClock(); });
  timeline.addEventListener('change', () => {
    const position = pendingTimelinePosition ?? Number(timeline.value); pendingTimelinePosition = undefined;
    if (player !== current) return;
    if (current.transcoded) void startCompatibility(current, position);
    else if (!current.live && playDuration(current) > 0) { video.currentTime = Math.max(0, Math.min(playDuration(current), Number(position) || 0)); updateClock(); }
  });
  timeline.addEventListener('pointercancel', () => { pendingTimelinePosition = undefined; updateClock(); });
  current.updateClock = updateClock;
  video.addEventListener('loadedmetadata', () => {
    if (player !== current) return;
    video.playbackRate = current.preferences.speed;
    if (current.transcoded) { updateClock(); return; }
    if (current.position > 0) {
      try { video.currentTime = Number.isFinite(video.duration) ? Math.min(current.position, Math.max(0, video.duration - 1)) : current.position; }
      catch { notify('当前线路无法跳转到保存的时间，请手动选择进度。'); }
      current.position = 0;
      current.introHandled = true;
    } else if (current.catalog && !current.introHandled && Number.isFinite(video.duration)) {
      current.introHandled = true;
      if (current.preferences.introSeconds > 0) video.currentTime = Math.min(current.preferences.introSeconds, Math.max(0, video.duration - 1));
    }
  });
  let playingGeneration;
  video.addEventListener('pause', () => {
    if (player !== current || !video.paused) return;
    if (current.live && current.liveWatch && playingGeneration === current.mediaVersion && !video.error && !video.ended) {
      current.liveWatch.paused = true;
      clearTimeout(current.loadTimer); clearTimeout(current.stallTimer);
    }
    // A user can pause a pending play() before even the metadata arrives.
    // Ignore pauses queued by detaching a previous source.
    if (current.quarkAsset && !current.transcoded && !current.transcodeLoading && !current.qualityPausing &&
        playingGeneration && playingGeneration === current.mediaVersion && video.readyState < 2 && !video.error) {
      current.quarkPaused = true;
      clearTimeout(current.loadTimer);
    }
    if (video.readyState < 1 || (current.transcoded && !(current.transcodeReady && current.mediaPlayed || current.quarkPaused))) return;
    clearQuarkStall();
    if (current.quarkAsset && !current.transcodeLoading && !video.error && !current.qualityPausing) current.quarkPaused = true;
    if (current.quarkRefreshing) { current.quarkRefreshCancelled = true; current.failed = true; note.textContent = '已暂停自动恢复，可点击“重试夸克播放”继续。'; note.className = 'player-note error-message'; setQuarkPlaybackStatus(current, 'error'); }
    void saveHistory(current); pauseCompatibility(current);
    clearInterval(current.danmakuTimer); current.danmakuTimer = null; current.overlay?.classList.add('paused');
  });
  video.addEventListener('seeked', () => { if (player === current && current.quarkAsset) void saveHistory(current); });
  for (const event of ['seeking', 'seeked']) video.addEventListener(event, () => { if (player === current) updateClock(); });
  video.addEventListener('play', () => {
    if (player !== current) return;
    if (current.transcodePause) { if (!video.paused) resumeVideo(current); return; }
    if (current.live && current.liveWatch?.paused && !video.paused) {
      livePlayPrompt(current);
      watchMediaStartup(current, current.mediaVersion);
    }
    if (current.quarkAsset && !current.transcoded && playingGeneration === current.mediaVersion && video.readyState < 2) {
      watchMediaStartup(current, current.mediaVersion);
    }
    playingGeneration = current.mediaVersion;
    current.quarkPaused = false;
  });
  video.addEventListener('ended', () => {
    if (player !== current) return;
    if (current.live && (current.stationFeed || current.programFeed)) { void recoverLive(current); return; }
    void saveHistory(current, true);
    if (current.catalog && !current.quarkOnly && current.preferences.autoNext && !current.nextPending) { current.nextPending = true; void nextEpisode(current); }
  });
  video.addEventListener('loadeddata', () => { if (player === current && !current.transcodePause && !current.transcodeLoading) { if (!current.live && (!current.quarkAsset || hasVideoFrame(video))) { clearTimeout(current.loadTimer); if (current.transcoded) current.transcodeReady = true; if (current.catalog) reportPlayback(current, 'ok'); } if (current.qualitySwitch?.paused) { clearTimeout(current.loadTimer); current.quarkPaused = true; video.pause(); note.textContent = '已暂停'; } delete current.qualitySwitch; updateClock(); resetDanmaku(current); } });
  const markPlaying = () => {
    if (player !== current || current.transcodePause || current.transcodeLoading || current.quarkRefreshing || current.quarkPlaybackRequest || current.quarkAsset && (current.quarkSelectedAsset && current.quarkSelectedAsset !== current.quarkAsset || video.paused || !hasVideoFrame(video))) return;
    if (current.quarkAsset) current.failed = false;
    if (current.live) {
      if (playingGeneration !== current.mediaVersion || !liveVideoProgress(current)) return;
    } else clearQuarkStall();
    if (current.quarkAsset && current.transcoded) current.transcodeReady = true;
    if (current.transcoded && !current.transcodeReady) return;
    delete current.quarkRestartPosition; clearTimeout(current.loadTimer); note.textContent = `${current.quarkAsset ? '夸克播放 · ' : ''}${current.transcoded ? `${compatibilityLabel(current)} · ` : ''}${current.live ? `正在直播 · ${current.detail.title}` : `${current.episodeName || current.detail.title} · 进度每 10 秒自动保存`}`; note.className = 'player-note'; setQuarkPlaybackStatus(current, 'playing'); current.overlay?.classList.remove('paused'); if (current.catalog) { startDanmakuSync(current); drawDanmaku(current); }
  };
  video.addEventListener('playing', () => { if (player === current && !video.paused) current.mediaPlayed = true; markPlaying(); });
  video.addEventListener('timeupdate', () => {
    if (player !== current) return;
    if (!current.live && current.stallTimer && video.currentTime > current.stallPosition + 0.25) clearQuarkStall();
    if (current.live || current.quarkAsset && current.quarkPlaybackStatus === 'loading') markPlaying();
    updateClock();
    if (!current.catalog || current.seekPreview) return;
    if (skipMarkedAd(current)) return;
    drawDanmaku(current);
    const outro = current.preferences.outroSeconds;
    const duration = playDuration(current);
    if (!current.quarkOnly && !video.paused && current.preferences.autoNext && outro > 0 && duration > 0 && playPosition(current) >= duration - outro && !current.nextPending && current.detail.lines[current.line]?.episodes[current.episode + 1]) {
      current.nextPending = true; if (current.quarkAsset) void saveHistory(current, true, true); void nextEpisode(current);
    }
  });
  function clearQuarkStall() { clearTimeout(current.stallTimer); current.stallTimer = null; }
  function watchQuarkStall() {
    const uhd = current.transcoded && current.transcodeQuality === 2160 && current.transcodeReady && current.mediaPlayed;
    if (player !== current || !current.quarkAsset || current.transcoded && !uhd || current.transcodeLoading || current.quarkRefreshing || current.failed || video.paused || video.ended || !hasVideoFrame(video) || current.stallTimer) return;
    const generation = current.mediaVersion;
    current.stallPosition = video.currentTime;
    current.stallTimer = setTimeout(() => {
      current.stallTimer = null;
      if (player !== current || current.mediaVersion !== generation || video.paused || video.ended || current.transcodeLoading || current.quarkRefreshing || current.failed) return;
      if (video.currentTime > current.stallPosition + 0.25) return watchQuarkStall();
      playbackError(current, { type: 'networkError', details: 'playbackStall' });
    }, uhd ? 30000 : 20000);
  }
  video.addEventListener('waiting', () => {
    if (player !== current || current.failed || current.quarkRefreshing) return;
    if (current.live && current.liveWatch && !video.paused) current.liveWatch.buffering = true;
    note.textContent = '正在缓冲…'; watchQuarkStall();
  });
  video.addEventListener('stalled', watchQuarkStall);
  video.addEventListener('error', () => { if (player === current && video.error) playbackError(current); });
  if (!current.live) current.timer = setInterval(() => {
    if (player !== current || video.paused) return;
    void saveHistory(current);
    if (current.detail.category === 'adult') {
      void api('/api/config').then(next => { if (player === current) applyConfig(next); }).catch(error => notify(`显示设置未同步：${error.message}`, true));
    }
  }, 10000);
  if (current.requiresCompatibility && !current.transcoded) void startCompatibility(current, current.position); else loadMedia(current);
  refreshPlaybackQuality(current); updateClock(); void saveHistory(current); if (current.quarkOnly) mountQuark(current);
}

function playbackError(current, hlsError) {
  if (player !== current || current.failed || current.quarkRefreshing || current.transcodePause) return;
  clearTimeout(current.loadTimer); clearTimeout(current.stallTimer); current.stallTimer = null;
  if (current.transcodeLoading) return;
  const status = Number(hlsError?.response?.code || hlsError?.response?.status) || 0;
  if (current.live && status === 409) {
    current.playlistSwitched = true;
    void recoverLive(current);
    return;
  }
  // Some Android TV decoders reject a MediaSource buffer but accept the same
  // stream through the system HLS player. Only retry NAS-served media once.
  if (hls && status < 400 && canUseNativeLive(current) &&
      (hlsError?.type === 'mediaError' || [3, 4].includes(current.video.error?.code) ||
       hlsError?.details === 'startupTimeout' && current.video.readyState >= 2 && !hasVideoFrame(current.video))) {
    void loadMedia(current, '正在尝试电视内置播放器…', true);
    return;
  }
  if (current.live && (current.stationFeed || current.programFeed) && current.transcoded) {
    void recoverLive(current);
    return;
  }
  if (current.transcoded) {
    // An expired local playlist can leave a frozen last frame while video.paused is false.
    // Reopen the same asset once, retaining the selected quality, subtitles and absolute time.
    const lostPlaylist = hlsError?.type === 'networkError' && ['levelLoadError', 'manifestLoadError'].includes(hlsError.details) && [404, 410].includes(status);
    if (current.quarkAsset && current.transcodeQuality === 2160 && current.transcodeReady && current.mediaPlayed &&
        current.transcodeId && !current.uhdRecoveryTried && !current.quarkPaused && !current.video.paused && !current.video.ended &&
        (lostPlaylist || hlsError?.details === 'playbackStall')) {
      const position = playPosition(current);
      current.uhdRecoveryTried = true;
      pauseCompatibility(current, { id: current.transcodeId, position });
      void startCompatibility(current, position);
      return;
    }
    const reason = status >= 400 && status <= 599 ? `转码媒体返回 HTTP ${status}`
      : hlsError?.details === 'startupTimeout' ? '等待首帧超时'
      : hlsError?.type === 'mediaError' || [3, 4].includes(current.video?.error?.code) ? '浏览器未能解码转码画面'
      : '转码媒体读取失败';
    const failure = `兼容播放中断（${reason}）`;
    current.position = playPosition(current); current.failed = true;
    delete current.seekPreview; current.updateClock?.();
    void stopTranscode(current.transcodeId); current.transcodeId = null;
    if (current.quarkAsset && current.quarkColorSpace === 'dolby-vision' && current.bitmapSubtitle === undefined && !current.transcodeReady && !current.uhdRecoveryTried && !current.quarkPaused && !current.flow.officialSdrFallbackTried) {
      current.flow.officialSdrFallbackTried = true;
      current.quarkRefreshing = true; current.quarkRefreshCancelled = false;
      hls?.stopLoad?.();
      current.note.textContent = `${failure}，正在尝试夸克官方线路…`; current.note.className = 'player-note';
      void playQuark(current, current.quarkAsset, () => !current.quarkRefreshCancelled && !current.quarkPaused, current.flow, failure).finally(() => { current.quarkRefreshing = false; });
      return;
    }
    if (current.transcodeReady || current.uhdRecoveryTried) {
      current.compatibilityPhase = 'interrupted';
      current.video.pause();
      current.updateClock?.();
      current.showFilmControls?.();
    }
    current.note.textContent = `${failure}，请点击“重新兼容播放”重试。`; current.note.className = 'player-note error-message';
    if (current.live) showLiveFailure(current, failure);
    setQuarkPlaybackStatus(current, 'error'); return;
  }
  if (current.quarkAsset) {
    const noFrame = current.video?.readyState >= 2 && !hasVideoFrame(current.video);
    const decodeError = status < 400 && (noFrame || (hlsError
      ? hlsError.type === 'mediaError'
      : [3, 4].includes(current.video?.error?.code)));
    const networkError = hlsError ? hlsError.type === 'networkError' && (!status || [401, 403, 408, 410, 412].includes(status) || status >= 500) : current.video?.error?.code === 2;
    const canRecover = !current.quarkOfficialFallback && !current.quarkPaused;
    if (decodeError && canRecover && !current.flow.transcodeTried) { void startCompatibility(current, playPosition(current), true); return; }
    if (networkError && canRecover && !current.flow.quarkRefreshTried) {
      current.canReuseOfficialUrl = !status || status === 408 || status >= 500;
      current.flow.quarkRefreshTried = true; current.quarkRefreshing = true; current.quarkRefreshCancelled = false;
      hls?.stopLoad?.(); current.note.textContent = '正在重新连接夸克，恢复后将从当前进度继续播放…'; current.note.className = 'player-note'; setQuarkPlaybackStatus(current, 'loading');
      void playQuark(current, current.quarkAsset, () => current.quarkRefreshing && !current.quarkRefreshCancelled && !current.quarkPaused, current.flow).finally(() => { current.quarkRefreshing = false; });
      return;
    }
    if (networkError && canRecover && ![401, 403, 429].includes(status) && !current.flow.transcodeTried) { void startCompatibility(current, playPosition(current), true); return; }
    const reason = status === 429 ? '媒体请求返回 HTTP 429，请求过于频繁，请稍后重试' : status ? `媒体请求返回 HTTP ${status}` : hlsError?.details === 'startupTimeout' ? '视频加载超时' : hlsError?.details === 'playbackStall' ? '持续缓冲，暂时无法继续播放' : networkError ? '播放连接中断' : decodeError ? '浏览器无法解码当前视频' : '当前视频暂时无法播放';
    current.failed = true; current.note.textContent = noFrame && !status ? '播放源没有可解码的视频画面，请尝试兼容播放或选择其他官方在线版本。' : `夸克播放中断：${reason}。可重试夸克播放，或${current.quarkOnly ? '返回夸克资源' : '返回原线路；原影视源不会因此停用'}。`; current.note.className = 'player-note error-message'; setQuarkPlaybackStatus(current, 'error'); return;
  }
  if (current.catalog) void recoverPlayback(current);
  else if (current.live) void recoverLive(current);
  else { current.note.textContent = '当前地址无法播放，请更换链接或打开原链接。'; current.note.className = 'player-note error-message'; }
}

async function recoverPlayback(current) {
  if (player !== current || current.recovering || current.failed || current.stamp !== routeVersion || current.request !== playVersion) return;
  current.recovering = true;
  current.position = playPosition(current);
  if (current.proxyUrl && !current.usedProxy) {
    current.usedProxy = true; current.recovering = false;
    if (current.proxyButton) { current.proxyButton.textContent = '切回直连'; current.proxyButton.classList.add('selected'); }
    loadMedia(current, '直连失败，正在尝试兼容转发…'); return;
  }
  if (current.started) reportPlayback(current, 'error');
  current.note.textContent = '当前地址无法播放，正在查找其他影视源…';
  const request = current.request;
  const candidates = await loadCandidates(current.detail, current.stamp);
  if (player !== current || request !== playVersion || current.stamp !== routeVersion) return;
  const candidate = current.flow.tried.size < 3 ? candidates.find(item => !current.flow.tried.has(item.source)) : null;
  if (candidate) { await switchSource(current.detail, candidate, current.flow); return; }
  if (!current.flow.transcodeTried && ['hls', 'mp4'].includes(current.type)) { current.recovering = false; await startCompatibility(current, current.position, true); return; }
  current.failed = true; current.recovering = false;
  current.note.textContent = '自动尝试已结束。请手动切换影视源、线路或剧集，也可以打开原链接。'; current.note.className = 'player-note error-message';
}

function attemptPlay(current, generation) {
  if (player !== current || generation !== current.mediaVersion || current.quarkPaused || current.transcodePause) return;
  void current.video.play().catch(error => {
    if (player !== current || generation !== current.mediaVersion) return;
    if (error.name === 'NotAllowedError') {
      clearTimeout(current.loadTimer);
      if (current.liveWatch) {
        current.liveWatch.paused = true; clearTimeout(current.stallTimer);
        if (tvMode) {
          current.liveWatch.needsGesture = true;
          livePlayPrompt(current, '按确定播放');
          current.note.textContent = '电视需要确认才能起播，请按遥控器确定键。';
          return;
        }
      }
      current.note.textContent = '视频已准备好，浏览器需要你点击播放器的播放按钮开始。';
    }
    else if (error.name !== 'AbortError') playbackError(current);
  });
}

// A manifest, loadeddata and even a moving audio clock do not establish that TV
// pictures are playing. Arm a new deadline only on actual picture progress.
function liveVideoProgress(current) {
  const { video, liveWatch: watch } = current;
  if (!watch || watch.paused || watch.generation !== current.mediaVersion || current.failed || current.recovering ||
      video.paused || video.ended || video.seeking || video.readyState < 2 || !hasVideoFrame(video)) return false;
  const stats = video.getVideoPlaybackQuality?.();
  const frames = stats ? stats.totalVideoFrames - (stats.droppedVideoFrames || 0) : video.webkitDecodedFrameCount;
  const position = video.currentTime;
  if (watch.position === undefined || position < watch.position || frames < watch.frames) {
    watch.position = position; watch.frames = frames;
    return false;
  }
  if (position - watch.position < 0.2 || Number.isFinite(frames) && frames === watch.frames) return false;
  watch.position = position; watch.frames = frames;
  clearTimeout(current.loadTimer); clearTimeout(current.stallTimer);
  current.stallTimer = setTimeout(() => recoverLiveStall(current, watch), 4000);
  if (watch.ready && !watch.buffering) return false;
  watch.ready = true; watch.buffering = false;
  livePlayPrompt(current);
  if (current.managed && tvMode) liveRemote?.rememberWatched(current.channel.id);
  if (current.transcoded) current.transcodeReady = true;
  if (!current.transcoded || current.stationFeed) reportLive(current, 'ok');
  return true;
}

function recoverLiveStall(current, watch) {
  const { video } = current;
  if (player !== current || current.liveWatch !== watch || watch.generation !== current.mediaVersion ||
      current.failed || current.recovering || current.transcodeLoading || watch.paused || video.paused || video.ended) return;
  const now = performance.now();
  // Give ABR one chance to repair a gap. A second freeze on this transport in
  // the same 30s window goes straight to the existing, bounded failover flow.
  if (watch.repairedAt !== undefined && now - watch.repairedAt < 30000) {
    playbackError(current, { type: 'networkError', details: 'playbackStall' });
    return;
  }
  watch.repairedAt = now; watch.buffering = true;
  current.note.textContent = '直播画面停顿，正在恢复…';
  current.stallTimer = setTimeout(() => recoverLiveStall(current, watch), 4000);
  if (!current.transcoded || current.stationFeed) {
    reportLive(current, 'stall');
    if (hls?.autoLevelEnabled && hls.levels?.length > 1) hls.nextAutoLevel = 0;
    const sync = hls?.liveSyncPosition;
    if (Number.isFinite(sync) && sync > video.currentTime + 1 && !video.seeking) {
      try { video.currentTime = sync; } catch { /* The deadline still covers non-seekable live streams. */ }
    }
  }
}

function watchMediaStartup(current, generation) {
  clearTimeout(current.loadTimer);
  const video = current.video;
  if (current.live) current.liveWatch = { generation };
  current.loadTimer = setTimeout(() => {
    const pending = current.live ? !current.liveWatch?.ready && !current.liveWatch?.paused
      : video.readyState < 2 || current.quarkAsset && !hasVideoFrame(video);
    if (player === current && generation === current.mediaVersion && pending) {
      playbackError(current, { type: 'networkError', details: 'startupTimeout' });
    }
  }, current.live && (current.stationFeed || current.programFeed) ? 20000 : current.live && !current.transcoded ? 10000 : 15000);
}

async function loadMedia(current, message = '正在连接播放地址…', nativeLive = false) {
  // Ignore queued pause events from the previous media until this load actually plays.
  current.mediaPlayed = false;
  if (current.live) { clearTimeout(current.stallTimer); delete current.liveWatch; livePlayPrompt(current); }
  if (!current.transcoded) delete current.compatibilityPhase;
  const generation = (current.mediaVersion || 0) + 1; current.mediaVersion = generation;
  if (hls) { hls.destroy(); hls = null; }
  clearTimeout(current.loadTimer);
  applySubtitleTrack(current);
  const url = mediaUrl(current.usedProxy ? current.proxyUrl : current.url);
  if (!url) return playbackError(current);
  current.note.className = 'player-note'; current.note.textContent = message;
  setQuarkPlaybackStatus(current, 'loading');
  const video = current.video;
  current.updateClock?.();
  current.qualityLevels = []; refreshPlaybackQuality(current);
  if (current.type === 'hls' && !nativeLive) {
    try { await ensureHls(); }
    catch (error) {
      if (player === current && generation === current.mediaVersion) {
        if (canUseNativeLive(current)) return loadMedia(current, '正在尝试电视内置播放器…', true);
        if (current.seekPreview) { current.position = current.seekPreview.from; delete current.seekPreview; }
        current.failed = true; current.updateClock?.(); current.note.textContent = error.message; current.note.className = 'player-note error-message'; setQuarkPlaybackStatus(current, 'error');
        if (current.live) showLiveFailure(current, '播放器组件加载失败');
      }
      return;
    }
    if (player !== current || generation !== current.mediaVersion) return;
  }
  watchMediaStartup(current, generation);
  if (current.live && tvMode) {
    const connecting = current.transcoded ? '正在连接兼容播放…' : '正在连接 ' + current.channel.name + '…';
    livePlayPrompt(current, nativeLive || current.liveAlternateTried && !current.transcoded ? message : connecting);
  }
  if (!nativeLive && current.type === 'hls' && window.Hls?.isSupported()) {
    const quality = current.live && !current.transcoded ? liveQuality(current.channel.streams[current.line]) : null;
    const selectLevel = Boolean(quality) || !current.live;
    const liveBuffer = current.live && !current.transcoded ? {
      lowLatencyMode: false, liveSyncDurationCount: 4, liveMaxLatencyDurationCount: 10,
      abrBandWidthFactor: 0.8, abrBandWidthUpFactor: 0.6,
    } : {};
    if (current.live && tvMode && legacyTvWebView) {
      // WebView 74 rejects the whole MSE append if the first B-frame reorder
      // puts DTS before zero. Station transcodes already disable B-frames.
      Object.assign(liveBuffer, { timelineOffset: current.stationFeed && current.transcoded ? 0 : 0.15, enableWorker: false, lowLatencyMode: false, maxBufferLength: 15,
        maxMaxBufferLength: 30, backBufferLength: 4, maxBufferSize: 16 * 1024 * 1024 });
    }
    if (current.stationFeed && current.transcoded) Object.assign(liveBuffer, { lowLatencyMode: false, liveSyncDurationCount: 7, maxBufferHole: 0.5 });
    if (current.programFeed && !current.transcoded) Object.assign(liveBuffer, { maxBufferLength: 30, maxBufferSize: 24 * 1024 * 1024 });
    hls = new window.Hls({ maxBufferLength: 30, maxMaxBufferLength: 60, backBufferLength: 20, maxBufferSize: 32 * 1024 * 1024, ...liveBuffer, ...(current.transcoded ? { startPosition: 0 } : {}), ...(selectLevel ? { autoStartLoad: false } : {}) }); const instance = hls; hls.loadSource(url); hls.attachMedia(video);
    hls.on(window.Hls.Events.ERROR, (_event, data) => {
      const switched = current.live && (data.response?.code || data.response?.status) === 409;
      if (player === current && generation === current.mediaVersion && (data.fatal || switched)) playbackError(current, data);
    });
    hls.on(window.Hls.Events.MANIFEST_PARSED, (_event, data) => {
      if (player !== current || generation !== current.mediaVersion) return;
      const levels = data?.levels || instance.levels || [];
      current.qualityLevels = levels; refreshPlaybackQuality(current);
      if (selectLevel) {
        const choices = levels.map((level, index) => ({ ...level, index })).filter(level => Number.isInteger(level.height) && level.height > 0);
        const preferred = choices.filter(level => level.height <= 1080).sort((a, b) => b.height - a.height || (a.bitrate || 0) - (b.bitrate || 0))[0] || choices.sort((a, b) => a.height - b.height)[0];
        const index = quality ? hlsInitialLevel(levels, quality) : current.quarkAsset && !current.transcoded ? -1 : preferred?.index ?? -1;
        if (index >= 0 || current.quarkAsset && !current.transcoded) instance.startLevel = index;
        instance.startLoad?.(current.transcoded ? 0 : -1);
      }
      applySubtitleTrack(current); attemptPlay(current, generation);
    });
  } else if (current.type === 'hls' && !video.canPlayType('application/vnd.apple.mpegurl')) {
    clearTimeout(current.loadTimer); playbackError(current, { type: 'mediaError', details: 'manifestIncompatibleCodecsError' });
  } else { video.src = url; attemptPlay(current, generation); }
}

async function nextEpisode(current) {
  if (!current.catalog) return;
  if (current.quarkOnly) returnFromQuark(current);
  else
  if (current.detail.lines[current.line]?.episodes[current.episode + 1]) await startEpisode(current.detail, current.line, current.episode + 1);
  else notify('已播放到这条线路的最后一集。');
}

function saveHistory(current, ended = false, completed = false, keepalive = false) {
  if (current.live || current.started === false || Number.isFinite(current.quarkRestartPosition)) return Promise.resolve();
  const record = historyRecord(current), body = progressWrite(record);
  library.history = [record, ...library.history.filter(item => item.key !== record.key)];
  const save = () => api('/api/history', { method: 'POST', body, keepalive });
  const saved = keepalive ? save() : historyQueue.catch(() => {}).then(save);
  historyQueue = saved;
  return Promise.all([saved.catch(error => { if (!current.saveFailed) { current.saveFailed = true; notify(`观看记录未保存：${error.message}`, true); } }), queueQuarkProgress(current, ended, keepalive, completed)]);
}

function stopPlayer(invalidate = true) {
  if (invalidate) playVersion++;
  const current = player; player = null;
  if (!current) return Promise.resolve();
  const save = saveHistory(current);
  if (current.live) { current.liveRequest?.abort(); liveRemote?.clear(); }
  current.quarkPlaybackRequest?.abort(); current.transcodeRequest?.abort();
  delete current.compatibilityPhase;
  current.clearFilmControls?.();
  clearInterval(current.timer);
  clearInterval(current.danmakuTimer); clearDanmaku(current);
  clearTimeout(current.loadTimer); clearTimeout(current.stallTimer);
  clearTimeout(current.quarkTimer);
  current.cancelQuarkSearch?.();
  for (const request of current.subtitleRequests || []) request.abort();
  clearSubtitleTrack(current);
  if (hls) { hls.destroy(); hls = null; }
  if (current.video) { current.video.pause(); current.video.removeAttribute('src'); current.video.load(); }
  if (current.frame) current.frame.src = 'about:blank';
  return Promise.all([save, current.transcodePause && !current.transcodePause.error ? current.transcodePause.promise : stopTranscode(current.transcodeId, true)]);
}

function openLink(url, resume = false) {
  const safe = httpUrl(url); if (!safe) throw new Error('视频链接必须是有效的 HTTP 或 HTTPS 地址。');
  const parsed = new URL(safe);
  const previous = library.history.find(item => item.key === `link:${safe}`);
  const data = { key: `link:${safe}`, title: parsed.hostname, year: '', type: 'movie', poster: '', source: '', id: '' };
  const heading = section('链接播放'); heading.append(node('p', safe, 'muted'));
  const host = node('div', undefined, 'player-host'); host.id = 'player-host';
  content.replaceChildren(heading, host);
  player = { detail: data, url: safe, type: /\.m3u8$/i.test(parsed.pathname) ? 'hls' : /\.mp4$/i.test(parsed.pathname) ? 'mp4' : 'page', mode: 'direct', position: resume ? previous?.position || 0 : 0, parser: previous?.parser };
  mountPlayer(player);
}

function formatDate(value) {
  if (!value) return '尚未运行';
  const date = new Date(value); return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : '尚未运行';
}

function settingsSection(title, overview, className = '') {
  const panel = node('details', undefined, `settings-section ${className}`.trim()); panel.open = openSettingsSections.has(title);
  const summary = node('summary', undefined, 'settings-summary'); summary.tabIndex = 0; summary.append(node('h2', title), node('small', overview, 'settings-summary-info')); panel.append(summary);
  panel.addEventListener('toggle', () => { if (panel.isConnected) { if (panel.open) openSettingsSections.add(title); else openSettingsSections.delete(title); } });
  return panel;
}

function quarkCatalogStatusPanel() {
  const panel = settingsSection('夸克片库收录进度', '正在读取收录进度…');
  panel.id = 'quark-catalog-status';
  const summary = $('.settings-summary-info', panel);
  const status = node('div', '正在读取收录进度…', 'maintenance-status');
  status.setAttribute('aria-live', 'polite');
  panel.append(status);
  const states = { waiting: '等待收录', indexing: '正在收录', ready: '已就绪', retrying: '等待重试' };
  function draw(data, failed) {
    summary.textContent = data ? quarkCatalogCountLabel(data) : '收录进度暂不可用';
    status.replaceChildren();
    if (failed) status.append(node('p', data ? '收录进度暂未更新，显示上次读取的数据。' : '收录进度暂不可用，稍后会自动重试。', 'maintenance-error'));
    if (!data) return;
    const douban = data.douban || {}, netflix = data.netflix || {};
    const categories = Object.entries(quarkCategories);
    const available = categories.filter(([key]) => douban.categories?.[key]?.state === 'ready' || douban.categories?.[key]?.updatedAt).length;
    const schedule = [douban.syncing && '正在收录', `本地可浏览 ${available}/${categories.length} 个分类`, douban.nextAt && `下次检查 ${formatDate(douban.nextAt)}`];
    status.append(node('h3', '豆瓣目录'), node('p', schedule.filter(Boolean).join(' · '), 'maintenance-summary'),
      node('p', '分类数量包含本地所有来源，状态与检查时间对应豆瓣目录。', 'maintenance-summary'));
    const list = node('ul', undefined, 'maintenance-list quark-status-list');
    for (const [key, title] of categories) {
      const { state, updatedAt, error } = douban.categories?.[key] || {};
      const count = data.counts[key];
      const row = node('li', undefined, 'maintenance-row');
      const color = state === 'ready' ? ' state-ok' : state === 'retrying' ? ' state-quarantined' : '';
      row.append(node('strong', `${title} · ${validCatalogCount(count) ? catalogCount(count) : '—'} 部`),
        node('span', states[state] || '等待收录', `maintenance-state${color}`),
        node('small', [updatedAt ? `上次成功检查 ${formatDate(updatedAt)}` : '尚未完成首次检查', error].filter(Boolean).join(' · '), 'muted'));
      list.append(row);
    }
    status.append(list, node('h3', '奈飞片库（TMDB / JustWatch）'));
    const netflixState = !netflix.configured ? '尚未配置 TMDB' : netflix.syncing ? '正在同步' : netflix.error ? '等待重试' : netflix.updatedAt ? '已同步' : '等待首次同步';
    const regions = netflix.configured && validCatalogCount(netflix.completed) && netflix.total > 0 && validCatalogCount(netflix.total)
      && `已完成 ${netflix.completed}/${netflix.total} 个地区`;
    const progress = [netflixState, regions, netflix.updatedAt && `上次完成同步 ${formatDate(netflix.updatedAt)}`];
    status.append(node('p', progress.filter(Boolean).join(' · '), 'maintenance-summary'));
    if (netflix.error) status.append(node('p', netflix.error, 'maintenance-error'));
    const expanded = data.expanded;
    if (expanded) {
      status.append(node('h3', '全球电影目录（TMDB）'));
      const state = !expanded.configured ? '尚未配置 TMDB' : expanded.error ? '等待重试' : expanded.syncing ? '正在核实资料' : expanded.updatedAt ? '已检查候选' : '等待首次同步';
      const checks = expanded.total > 0 && `已检查 ${catalogCount(expanded.checked)}/${catalogCount(expanded.total)} 条候选`;
      const approved = `资料齐全 ${catalogCount(expanded.eligible)} 部`;
      const progress = expanded.changeProgress;
      const changes = progress && `影片变更 ${progress.day} 已同步 ${catalogCount(progress.completed)}/${catalogCount(progress.pages)} 页`;
      const next = expanded.nextAt && `下次检查 ${formatDate(expanded.nextAt)}`;
      status.append(node('p', [state, checks, approved, changes, next].filter(Boolean).join(' · '), 'maintenance-summary'));
      if (expanded.error) status.append(node('p', expanded.error, 'maintenance-error'));
    }
  }
  return { panel, draw };
}

function maintenancePanel(stamp) {
  const panel = settingsSection('影视源维护', '检测接口、更新订阅与发现新源'); panel.append(node('p', '服务端根据后台模式定期检测影视接口、刷新直播列表并分批探测线路，更新订阅和发现公开的新订阅。检测通过不代表所有内容都能播放，播放器只展示当前已验证可用的选项。修改配置后请先保存，再手动更新或发现订阅。', 'muted'));
  panel.append(node('p', '发现的新源通过验证后自动加入。影视源连续失败 3 次且距首次失败至少 1 小时后会自动隔离，暂停参与搜索；后台重试成功后自动恢复。隔离保留配置，不会硬删除你添加的影视源。', 'muted'));
  const actions = node('div', undefined, 'settings-actions');
  const status = node('div', '正在读取维护状态…', 'maintenance-status'); status.setAttribute('aria-live', 'polite');
  let version = 0;
  function drawState(data) {
    status.replaceChildren();
    const running = typeof data.running === 'object' && data.running ? Object.values(data.running).some(Boolean) : Boolean(data.running);
    status.append(node('p', `${running ? '维护任务正在运行 · ' : ''}最近检测：${formatDate(data.lastProbe)} · 最近订阅更新：${formatDate(data.lastUpdate)}`, 'maintenance-summary'));
    const schedule = [(data.backgroundMode || data.discovery?.backgroundMode) === 'low' ? '低负载模式' : '', Number.isFinite(data.probeIntervalMinutes) ? `后台检测每 ${data.probeIntervalMinutes} 分钟` : '', Number.isFinite(data.updateIntervalMinutes) ? `订阅更新每 ${data.updateIntervalMinutes} 分钟` : '', Number.isFinite(data.discovery?.intervalMinutes) ? `订阅发现每 ${data.discovery.intervalMinutes} 分钟` : ''].filter(Boolean);
    if (schedule.length) status.append(node('p', schedule.join(' · '), 'maintenance-summary'));
    if (data.discovery) {
      const found = data.discovery.candidates || [];
      status.append(node('p', `${data.discovery.running ? '正在发现新订阅 · ' : ''}最近发现：${formatDate(data.discovery.lastDiscovery)} · 新增 ${found.filter(item => item.added).length} 个订阅`, 'maintenance-summary'));
      if (data.discovery.retiredCount) status.append(node('p', `已撤下 ${data.discovery.retiredCount} 个持续失效的自动订阅，仍按退避复查；用户添加或修改的配置不会自动撤下。`, 'maintenance-summary'));
      for (const item of data.discovery.retired || []) status.append(node('p', `${item.name || item.id}：已撤下${item.reason ? ` · ${item.reason}` : ''}${item.retryAt ? ` · 下次复查：${formatDate(item.retryAt)}` : ''}`, 'muted'));
      for (const item of found.filter(item => item.added || item.error || item.reason || item.httpStatus)) {
        const code = Number(item.httpStatus), reason = code === 403 ? 'HTTP 403：访问受限或限流' : code === 404 ? 'HTTP 404：配置路径不存在' : code ? `HTTP ${code}` : '';
        status.append(node('p', `${item.name || item.url}：${item.added ? '验证通过，已自动加入订阅' : [reason, item.reason, item.error].filter(Boolean).join(' · ')}${item.retryAt ? ` · 下次重试：${formatDate(item.retryAt)}` : ''}`, item.error || code >= 400 ? 'maintenance-error' : 'muted'));
      }
    }
    for (const [key, title] of [['sources', '接口检测'], ['subscriptions', '订阅更新'], ['liveSources', '直播源列表']]) {
      const rows = data[key] || []; if (!rows.length) continue;
      status.append(node('h3', title)); const list = node('div', undefined, 'maintenance-list');
      for (const item of rows) {
        const row = node('div', undefined, 'maintenance-row');
        const state = item.status || (item.enabled === false ? 'disabled' : 'unknown');
        const caption = { ok: '可用', error: '失败', quarantined: '已隔离', disabled: '已停用', unknown: '未检测' }[state] || '未检测';
        const label = node('span', caption, `maintenance-state state-${['ok', 'error', 'quarantined', 'disabled', 'unknown'].includes(state) ? state : 'unknown'}`);
        row.append(node('strong', item.name || item.id), label, node('small', `${Number.isFinite(item.latencyMs) ? `${item.latencyMs} ms · ` : ''}${formatDate(key === 'subscriptions' ? item.lastUpdate || item.checkedAt : item.checkedAt)}`, 'muted'));
        if (item.error) row.append(node('p', item.error, 'maintenance-error'));
        if (item.failures || state === 'quarantined') row.append(node('p', [`连续失败 ${Number(item.failures) || 0} 次`, item.firstFailureAt ? `首次失败：${formatDate(item.firstFailureAt)}` : '', item.retryAt ? `下次重试：${formatDate(item.retryAt)}` : '', state === 'quarantined' ? '配置已保留，后台重试成功后自动恢复。' : ''].filter(Boolean).join(' · '), 'maintenance-detail muted'));
        list.append(row);
      }
      status.append(list);
    }
    if (!(data.sources?.length || data.subscriptions?.length || data.liveSources?.length)) status.append(node('p', '添加影视源、直播源或订阅后，可在这里检测和更新。', 'muted'));
  }
  async function run(action) {
    const request = ++version; probe.disabled = true; update.disabled = true; discover.disabled = true;
    status.replaceChildren(node('p', action === 'probe' ? '正在检测影视源，请稍候…' : action === 'update' ? '正在更新订阅，请稍候…' : action === 'discover' ? '正在发现并验证新订阅，请稍候…' : '正在读取维护状态…', 'muted'));
    try {
      const data = await api(action ? `/api/sources/${action}` : '/api/sources/status', action ? { method: 'POST', body: {}, timeoutMs: 150000 } : {});
      if (stamp !== routeVersion || request !== version || !status.isConnected) return;
      drawState(data);
      if (['update', 'discover'].includes(action)) {
        const latest = await api('/api/config');
        if (stamp !== routeVersion || request !== version || !status.isConnected) return;
        applyConfig(latest); updateSourceStatus(); renderSettings(); notify(action === 'discover' ? '订阅发现已完成，配置已刷新' : '订阅更新已完成，源配置已刷新');
      }
    } catch (error) { if (stamp === routeVersion && request === version && status.isConnected) status.replaceChildren(node('p', `维护状态读取失败：${error.message}`, 'error-message')); }
    finally { if (stamp === routeVersion && request === version) { probe.disabled = !((config.sources || []).length || (config.liveSources || []).length); update.disabled = ![...(config.subscriptions || []), ...(config.liveSources || [])].some(item => item.enabled !== false); discover.disabled = false; } }
  }
  const probe = button('立即检测影视源', () => void run('probe'), 'button small');
  const update = button('立即更新订阅', () => void run('update'), 'button small');
  const discover = button('发现新订阅', () => void run('discover'), 'button small');
  actions.append(probe, update, discover); panel.append(actions, status); void run(); return panel;
}

function quarkSettingsPanel(stamp) {
  const panel = settingsSection('夸克网盘', '账号连接、自动转存与到期清理', 'quark-settings'); panel.append(node('p', '在夸克影院匹配当前影片或剧集后自动转存并按片名、年份及季集整理名称；匹配不明确时请选择视频文件，准备完成后点击播放。可关闭自动转存，改为手动操作。自动清理只处理本应用管理、已看完且达到保留期限的文件，保留天数可改或关闭；其他目录和未看完文件不会删除。', 'muted'));
  const status = node('p', '正在读取账号状态…', 'muted'); status.setAttribute('aria-live', 'polite');
  const searchStatus = node('p', undefined, 'muted'); searchStatus.hidden = true; panel.append(status, searchStatus);
  const fields = node('div', undefined, 'quark-settings-fields'), inputs = {};
  for (const [key, label] of [['enabled', '启用夸克'], ['autoSave', '自动转存当前影片或剧集'], ['autoDownloadSubtitles', '转存后自动下载中文字幕'], ['cleanupEnabled', '定期清理已看完文件']]) {
    const field = node('label', label, 'player-option'), input = node('input'); input.type = 'checkbox'; input.setAttribute('aria-label', label); field.prepend(input); fields.append(field); inputs[key] = input;
  }
  const retentionLabel = node('label', '看完后保留天数'), retention = node('input'); retention.type = 'number'; retention.min = '0'; retention.max = '365'; retention.step = '1'; retention.value = '7'; retention.setAttribute('aria-label', '夸克看完后保留天数'); retentionLabel.append(retention); fields.append(retentionLabel);
  const dailyLabel = node('label', '每日最多转存次数'), dailyTransfers = node('input'); dailyTransfers.type = 'number'; dailyTransfers.min = '1'; dailyTransfers.max = '100'; dailyTransfers.step = '1'; dailyTransfers.required = true; dailyTransfers.value = '100'; dailyTransfers.setAttribute('aria-label', '每日最多转存次数'); dailyLabel.append(dailyTransfers); fields.append(dailyLabel);
  const searchLabel = node('label', '资源搜索接口（可选）'), search = node('input'); search.type = 'url'; search.placeholder = 'https://…'; search.setAttribute('aria-label', '夸克资源搜索接口'); searchLabel.append(search); fields.append(searchLabel);
  const cookieLabel = node('label', '官方网页登录 Cookie'), cookie = node('input'); cookie.type = 'password'; cookie.autocomplete = 'off'; cookie.placeholder = '留空保留已连接账号'; cookie.setAttribute('aria-label', '夸克账号 Cookie'); cookieLabel.append(cookie); fields.append(cookieLabel);
  const subtitleHelp = node('p', '开启自动下载后，匹配的中文字幕会保存到 NAS，所有设备都能使用。片库电影和有季集信息的剧集无需密钥即可使用 OpenSubtitles（公开）作为备用源。仅向该源提供公开片名或 IMDb 编号及季集信息，不上传视频。关闭自动下载后，播放时仍可使用已配置的字幕源。', 'muted');
  const subtitleFields = [
    ['ASSRT Token', 'assrtApiKey', 'assrtSubtitleProviderConfigured', 'https://secure.assrt.net/usercp.php'],
    ['SubDL API Key', 'subtitleApiKey', 'subtitleProviderConfigured', 'https://subdl.com/panel/api'],
    ['OpenSubtitles API Key', 'openSubtitlesApiKey', 'openSubtitlesProviderConfigured', 'https://www.opensubtitles.com/en/consumers'],
  ].map(([label, field, configured, href]) => {
    const keyLabel = node('label', label), input = node('input');
    input.type = 'password'; input.autocomplete = 'off'; keyLabel.append(input);
    const clearLabel = node('label', `清除 ${label}`, 'player-option'), clear = node('input');
    clear.type = 'checkbox'; clearLabel.hidden = true; clearLabel.prepend(clear);
    clear.addEventListener('change', () => { input.disabled = clear.checked; if (clear.checked) input.value = ''; });
    fields.append(keyLabel, clearLabel);
    subtitleHelp.append(' ', externalLink(`申请 ${label}`, href, 'text-link'));
    return { field, configured, input, clear, clearLabel };
  });
  panel.append(fields, node('p', '首次连接时，复制夸克官方网页文件列表请求 Request Headers 的 Cookie 完整值，支持 Cookie: 前缀。保存后清空此输入，账号凭证不会回填或包含在配置导出中。', 'muted'));
  const subtitleServices = node('div', undefined, 'muted');
  subtitleServices.hidden = true;
  panel.append(subtitleServices, subtitleHelp);
  const actions = node('div', undefined, 'settings-actions'); panel.append(actions);
  const cleanupStatus = node('p', undefined, 'muted'); cleanupStatus.setAttribute('aria-live', 'polite'); panel.append(cleanupStatus);
  const settingsInputs = [...Object.values(inputs), retention, dailyTransfers, search, cookie, ...subtitleFields.flatMap(({ input, clear }) => [input, clear])];
  for (const input of settingsInputs) input.disabled = true;
  let data = null, version = 0;
  const valid = request => stamp === routeVersion && panel.isConnected && request === version;
  function draw(next) {
    data = next; for (const [key, input] of Object.entries(inputs)) input.checked = next[key] === true;
    for (const input of settingsInputs) input.disabled = false; save.disabled = false;
    retention.value = String(next.retentionDays ?? 7); dailyTransfers.value = String(next.maxDailyTransfers ?? 100); search.value = next.searchApi || '';
    for (const { configured, input, clear, clearLabel } of subtitleFields) {
      input.placeholder = next[configured] ? '已配置，留空保留' : '选填，用于在线字幕匹配';
      clearLabel.hidden = !next[configured]; clear.checked = false;
    }
    const count = Number.isFinite(next.managedFiles) ? next.managedFiles : Array.isArray(next.managedFiles) ? next.managedFiles.length : Number.isFinite(next.managedFiles?.total) ? next.managedFiles.total : null;
    status.textContent = `${next.account?.connected ? `已连接 · ${next.account.label || '夸克账号'}` : '尚未连接夸克账号'}${count !== null ? ` · 管理 ${count} 个文件` : ''} · 最近清理：${formatDate(next.lastCleanup)}${next.lastError ? ` · ${next.lastError}` : ''}`;
    searchStatus.hidden = !next.searchPool; searchStatus.textContent = next.searchPool ? `自动备用搜索接口：可用 ${next.searchPool.healthy} 个 / 待验证 ${next.searchPool.pending} 个 / 暂不可用 ${next.searchPool.suspended} 个` : '';
    const saver = next.searchPool?.cloudSaver;
    const serviceNames = { fingerprint: '原片指纹（射手、迅雷）', chinese: '中文字幕专项搜索', subsense: 'SubSense' };
    const serviceStates = { ready: '已配置，尚未查询', found: '已匹配', ambiguous: '需手动选择', unavailable: '暂不可用',
      missing: '未找到匹配', noMetadata: '缺少影片资料', disabled: '未启用自动下载' };
    const services = (next.subtitleServices || []).filter(row => Object.hasOwn(serviceNames, row.id));
    subtitleServices.hidden = !services.length;
    subtitleServices.replaceChildren(node('h3', '字幕服务 · 最近查询'), ...services.map(row =>
      node('p', serviceNames[row.id] + ' · ' + (serviceStates[row.state] || '未知'))));
    if (services.some(row => row.id === 'fingerprint')) subtitleServices.append(node('p',
      '开启自动下载后，服务器会分段读取少量原片数据，仅向指纹服务发送文件特征。其他字幕源按公开片名、编号和季集匹配。'));
    if (saver) searchStatus.textContent += ' · CloudSaver ' + (saver.state === 'ok' ? '上次查询成功' : saver.state === 'unavailable' ? '暂不可用' : '已配置');
    const dailyBytes = next.maxDailyBytes ?? 3_000_000_000_000;
    limit.textContent = `每日转存上限：${next.maxDailyTransfers ?? 100} 次 / ${dailyBytes >= 1e12 ? `${(dailyBytes / 1e12).toFixed(1)} TB` : fileSize(dailyBytes)}。转存保留源文件画质，不会自动提升分辨率。`;
    disconnect.disabled = !next.account?.connected; cleanup.disabled = !next.account?.connected; repair.disabled = !next.account?.connected || !next.enabled;
  }
  async function load() {
    const request = ++version;
    try { const next = await api('/api/quark/settings'); if (valid(request)) draw(next); }
    catch (error) { if (valid(request)) status.textContent = `夸克设置暂时不可用：${error.message}`; }
  }
  const save = button('保存夸克设置', async () => {
    if (!retention.reportValidity() || !dailyTransfers.reportValidity() || !search.reportValidity() || retention.value === '') return;
    const request = ++version; save.disabled = true;
    try {
      const subtitleKeys = Object.fromEntries(subtitleFields.map(({ field, input, clear }) => [field, clear.checked ? '' : input.value.trim() || undefined]));
      const next = await api('/api/quark/settings', { method: 'PUT', body: { ...Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.checked])), retentionDays: Number(retention.value), maxDailyTransfers: Number(dailyTransfers.value), searchApi: search.value.trim(), ...(cookie.value.trim() ? { cookie: cookie.value.trim() } : {}), ...subtitleKeys }, timeoutMs: 35000 });
      if (!valid(request)) return;
      cookie.value = ''; for (const { input } of subtitleFields) input.value = '';
      draw(next); notify('夸克设置已保存');
    } catch (error) { if (valid(request)) status.textContent = `夸克设置未保存：${error.message}`; }
    finally { if (valid(request)) save.disabled = false; }
  }, 'button primary small');
  save.disabled = true;
  const disconnect = button('断开夸克账号', async () => {
    disconnect.disabled = true;
    try { await api('/api/quark/account', { method: 'DELETE' }); if (stamp !== routeVersion || !panel.isConnected) return; cookie.value = ''; await load(); notify('已断开账号，云文件保持原样'); }
    catch (error) { if (stamp === routeVersion) status.textContent = `账号未断开：${error.message}`; }
    finally { if (stamp === routeVersion && panel.isConnected) disconnect.disabled = !data?.account?.connected; }
  }, 'button small');
  const cleanup = button('清理到期已看完文件', async () => {
    cleanup.disabled = true;
    try {
      await quarkProgressQueue;
      const result = await api('/api/quark/cleanup', { method: 'POST', body: {}, timeoutMs: 60000 });
      if (stamp !== routeVersion || !panel.isConnected) return;
      await load();
      if (stamp !== routeVersion || !panel.isConnected) return;
      const details = [`已清理 ${Number(result.deleted) || 0} 个管理文件`];
      if (result.disabled) details.push('清理开关尚未启用');
      if (result.notWatched > 0) details.push(`${result.notWatched} 个尚未标记看完`);
      if (result.notDue > 0) details.push(`${result.notDue} 个仍在保留期内（${result.retentionDays ?? data?.retentionDays ?? 7} 天）`);
      if (result.leased > 0) details.push(`${result.leased} 个正在播放或刚停止，约 ${Math.ceil((result.leaseRemainingMs || 0) / 1000)} 秒后重试`);
      if (result.nextEligibleAt > 0) details.push(`下次最早可清理：${formatDate(result.nextEligibleAt)}`);
      if (result.recycled > (result.deleted || 0)) details.push(`${result.recycled - (result.deleted || 0)} 个已送入回收站，将继续核验释放容量`);
      if (result.errors > 0) details.push(`${result.errors} 个清理失败，请查看账号状态`);
      cleanupStatus.textContent = details.join('；'); notify(cleanupStatus.textContent, result.errors > 0);
    }
    catch (error) { if (stamp === routeVersion) status.textContent = `清理未完成：${error.message}`; }
    finally { if (stamp === routeVersion && panel.isConnected) cleanup.disabled = !data?.account?.connected; }
  }, 'button small');
  const repair = button('恢复专用目录', async () => {
    repair.disabled = true;
    try { const next = await api('/api/quark/folder/repair', { method: 'POST', body: {}, timeoutMs: 60000 }); if (stamp !== routeVersion || !panel.isConnected) return; draw(next); notify('专用目录已就绪，可返回影片重试转存'); }
    catch (error) { if (stamp === routeVersion && panel.isConnected) status.textContent = `目录恢复未完成：${error.message}`; }
    finally { if (stamp === routeVersion && panel.isConnected) repair.disabled = !data?.account?.connected || !data?.enabled; }
  }, 'button small'); repair.disabled = true;
  const limit = node('p', undefined, 'muted'); actions.append(save, disconnect, cleanup, repair, button('刷新夸克状态', () => void load(), 'button small'));
  panel.append(node('p', '保留天数设为 0 表示看完即可清理；默认 7 天。手动清理同样遵守保留期，正在播放或刚停止的文件会稍后再清理。', 'muted'), node('p', '确认原专用目录缺失后，可恢复目录继续转存；旧文件与额度记录保留，旧目录不再自动清理。', 'muted'), limit); void load(); return panel;
}

function playbackSettings() {
  const panel = settingsSection('播放偏好', '片头片尾 · 自动下一集 · 弹幕 · 倍速', 'playback-settings');
  const scope = node('select'); scope.setAttribute('aria-label', '适用范围');
  function addOption(select, value, text) {
    const option = node('option', text); option.value = String(value); select.append(option);
  }
  addOption(scope, householdKey, '家庭默认');
  const seen = new Set([householdKey]);
  for (const item of [...library.history, ...library.favorites]) {
    if (!item.source || !item.key || seen.has(item.key) || !visibleItem(item)) continue;
    addOption(scope, item.key, [item.title, item.year].filter(Boolean).join(' · '));
    seen.add(item.key);
  }
  const target = node('div', undefined, 'playback-target');
  const fields = node('div', undefined, 'playback-fields');
  const hint = node('p', '', 'muted'); hint.setAttribute('aria-live', 'polite');
  const actions = node('div', undefined, 'playback-actions');
  target.append(node('span', '适用范围'), scope);
  panel.append(target, hint, fields, actions);
  let row, inputs, currentKey, generation = 0, dirty = false, saving = false;
  function draw(data) {
    const prefs = normalizePreferences(data);
    inputs = {};
    function choice(key, title, values, format) {
      const field = node('div', undefined, 'playback-field');
      const control = node('select'); control.setAttribute('aria-label', title);
      for (const value of values) addOption(control, value, format(value));
      control.value = String(prefs[key]); inputs[key] = control;
      field.append(node('span', title), control); fields.append(field);
    }
    for (const [key, name] of [['introSeconds', '片头'], ['outroSeconds', '片尾']]) {
      const field = node('div', undefined, 'playback-field playback-skip');
      const title = '跳过' + name + '（秒）';
      const control = node('input'); control.setAttribute('aria-label', title);
      control.type = 'number'; control.min = '0'; control.max = '600'; control.step = '1';
      control.required = true; control.value = String(prefs[key]);
      inputs[key] = control;
      field.append(node('span', title), control);
      fields.append(field);
    }
    for (const [key, title] of [['autoNext', '自动下一集'], ['danmakuEnabled', '显示弹幕']]) {
      const label = node('label', title, 'playback-field player-option');
      const input = node('input'); input.type = 'checkbox'; input.checked = prefs[key]; input.setAttribute('aria-label', title);
      inputs[key] = input; label.prepend(input); fields.append(label);
    }
    choice('danmakuRows', '弹幕行数', Array.from({ length: 10 }, (_, i) => i + 1), value => value + ' 行');
    choice('speed', '默认倍速', playbackRates, value => value + '×');
    actions.append(button('保存播放偏好', () => void save().catch(error => notify(error.message, true)), 'button primary'));
    if (data.scope && currentKey !== householdKey) {
      actions.append(button('恢复家庭默认', () => void save(true).catch(error => notify(error.message, true)), 'button'));
    }
    const tip = tvMode ? '按确定调秒数，左右 10 秒，上下 1 秒。' : '';
    actions.append(node('small', tip + '0 秒不跳过。开启自动下一集且同线路有下一集时才跳片尾。夸克影院需手动选集。', 'muted'));
    hint.textContent = currentKey === householdKey ? '适用于未单独设置的影片。可从观看记录和收藏中选择单片设置。'
      : data.scope === 'inherited' || !data.updated && !data.scope ? '当前沿用家庭默认，保存后仅对这部影片生效。' : '本片单独设置，同一部剧的各集共用。';
  }
  async function load() {
    const request = ++generation;
    currentKey = scope.value; row = null; dirty = false;
    fields.replaceChildren(); actions.replaceChildren(); hint.textContent = '正在读取播放偏好…';
    try {
      const data = await readPlayerPreferences(currentKey);
      if (request !== generation || !panel.isConnected) return;
      row = data; draw(data);
    } catch (error) {
      if (request !== generation || !panel.isConnected) return;
      hint.textContent = '偏好读取失败：' + error.message;
      actions.append(button('重新读取播放偏好', load));
    }
  }
  async function save(followDefaults = false) {
    if (saving || !row) throw new Error('正在同步播放偏好，请稍后再试。');
    const body = { key: currentKey, followDefaults };
    if (!followDefaults) {
      for (const [key, input] of Object.entries(inputs)) {
        if (input.value === '' || !input.checkValidity()) {
          input.reportValidity();
          throw new Error('片头、片尾请填写 0 到 600 的整数。');
        }
        body[key] = input.type === 'checkbox' ? input.checked : Number(input.value);
      }
    }
    saving = true;
    const controls = Object.values(inputs);
    for (const control of controls) control.disabled = true;
    try {
      await api('/api/player/preferences', { method: 'PUT', body });
      if (!panel.isConnected) return;
      dirty = false;
      if (followDefaults) {
        if (tvMode) tvAim(scope);
        await load();
      } else if (currentKey !== householdKey) hint.textContent = '本片单独设置，同一部剧的各集共用。';
      notify('播放偏好已保存，下次播放生效');
    } finally {
      saving = false;
      for (const control of controls) control.disabled = false;
    }
  }
  scope.addEventListener('change', () => {
    if (saving || dirty) {
      scope.value = currentKey;
      notify('请先保存当前播放偏好，再切换适用范围。', true);
      return;
    }
    void load();
  });
  fields.addEventListener('input', () => { dirty = true; });
  fields.addEventListener('change', () => { dirty = true; });
  panel.addEventListener('toggle', () => { if (panel.open && !currentKey) void load(); });
  return { panel, savePending: () => dirty ? save() : Promise.resolve() };
}

function renderSettings() {
  const stamp = routeVersion;
  const playback = playbackSettings();
  const draft = JSON.parse(JSON.stringify({ subscriptions: [], liveSources: [], ...config }));
  const page = document.createDocumentFragment();
  const tools = node('div', undefined, 'settings-actions');
  const save = button('保存全部设置', async () => {
    try {
      for (const kind of ['platforms', 'parsers', 'sources', 'subscriptions', 'liveSources']) {
        const ids = new Set();
        for (const item of draft[kind]) {
          if (!item.id.trim() || !item.name.trim()) throw new Error('每项都需要填写标识和名称。');
          if (ids.has(item.id)) throw new Error(`标识重复：${item.id}`); ids.add(item.id);
          if (!(kind === 'parsers' && item.url === '') && !(item.api || item.url || '').trim()) throw new Error(`${item.name} 的地址不能为空。`);
        }
      }
      save.disabled = true;
      await playback.savePending();
      applyConfig(await api('/api/config', { method: 'PUT', body: draft })); updateSourceStatus(); renderSettings(); notify('资源设置已保存');
    } catch (error) { notify(error.message, true); }
    finally { save.disabled = false; }
  }, 'button primary');
  const exportConfig = button('导出配置', async () => {
    try {
      const latest = await api('/api/config'); const blob = new Blob([JSON.stringify(latest, null, 2)], { type: 'application/json' }); const url = URL.createObjectURL(blob);
      const link = node('a'); link.href = url; link.download = 'vipvideo-config.json'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); notify('配置已导出，不包含密码和观看记录');
    } catch (error) { notify(error.message, true); }
  }, 'button');
  tools.append(save); page.append(tools, node('p', `${draft.sources.length} 个影视源 · ${draft.subscriptions.length} 个订阅 · ${draft.liveSources.length} 个直播源。按需展开设置；新增、排序、停用后点击「保存全部设置」。`, 'settings-note'));
  const sections = node('div', undefined, 'settings-directory'); page.append(sections);
  sections.append(playback.panel);
  const interfaceLabel = node('label', '本机界面模式'); const interfaceMode = node('select'); interfaceMode.setAttribute('aria-label', '本机界面模式');
  for (const [value, caption] of [['auto', '自动识别'], ['tv', '电视遥控'], ['standard', '手机 / 电脑']]) { const option = node('option', caption); option.value = value; interfaceMode.append(option); }
  interfaceMode.value = haquProjector ? 'tv' : tvPreference;
  interfaceMode.disabled = haquProjector;
  interfaceMode.addEventListener('change', () => { tvPreference = interfaceMode.value; try { localStorage.setItem('vipvideo-tv-mode', tvPreference); } catch {} applyTvMode(); });
  interfaceLabel.append(interfaceMode); tools.append(interfaceLabel);
  page.append(node('p', '界面模式仅保存到本机。遥控器按方向键移动，确定展开选项，返回取消。在画面上按左右键快退快进，按确定暂停或播放，按下键进入控制栏。', 'settings-note'));
  const display = settingsSection('分类显示', draft.showAdult ? '三级分类已显示 · 全家庭共用' : '三级分类已隐藏 · 全家庭共用');
  const adultLabel = node('label', '显示“三级”分类', 'display-option');
  const adultCheckbox = node('input'); adultCheckbox.type = 'checkbox'; adultCheckbox.checked = draft.showAdult === true; adultCheckbox.setAttribute('aria-label', '显示“三级”分类'); adultCheckbox.addEventListener('change', () => { draft.showAdult = adultCheckbox.checked; });
  adultLabel.prepend(adultCheckbox); display.append(adultLabel, node('p', '敏感电影、电视剧和动漫集中到该分类。关闭后，相关搜索、收藏和观看记录会隐藏，重新开启后恢复显示。此设置由家庭内所有设备共用。', 'muted')); sections.append(display);
  const importer = settingsSection('导入资源配置', '导入 / 导出 JSON 配置与添加内置源'); importer.append(node('p', '支持 MoonTV / KatelyaTV 的 api_site 等影视源 JSON，以及本应用导出的配置。服务端校正常见配置格式和地址，按标识合并。', 'muted'));
  const file = node('input', undefined, 'import-file'); file.type = 'file'; file.accept = '.json,application/json'; file.setAttribute('aria-label', '选择配置 JSON 文件');
  const json = node('textarea', undefined, 'config-json'); json.rows = 5; json.spellcheck = false; json.setAttribute('aria-label', '配置 JSON'); json.placeholder = '{"api_site":{"example":{"name":"示例影视源","api":"https://example.com/api.php/provide/vod/"}}}';
  file.addEventListener('change', async () => {
    try { if (file.files[0]) { if (file.files[0].size > 1048576) throw new Error('配置文件不能超过 1 MB。'); json.value = await file.files[0].text(); } }
    catch (error) { notify(error.message, true); }
  });
  const importButton = button('校验并导入', async () => {
    try { importButton.disabled = true; acceptImport(await api('/api/config/import', { method: 'POST', body: { config: json.value } })); updateSourceStatus(); renderSettings(); notify(importWarnings.length ? `资源配置已导入，有 ${importWarnings.length} 条导入提示` : '资源配置已导入'); }
    catch (error) { notify(`导入失败：${error.message}`, true); }
    finally { importButton.disabled = false; }
  }, 'button');
  const importActions = node('div', undefined, 'settings-actions'); importActions.append(importButton, presetButton(), exportConfig);
  importer.append(file, json, importActions);
  if (importWarnings.length) {
    const warnings = node('div', undefined, 'notice import-warnings'); warnings.setAttribute('role', 'status');
    warnings.append(node('h3', `上次成功导入的提示（${importWarnings.length} 条）`));
    for (const message of importWarnings) warnings.append(node('p', message));
    importer.append(warnings);
  }
  sections.append(importer);
  const catalogStatus = quarkCatalogStatusPanel();
  sections.append(catalogStatus.panel);
  sections.append(maintenancePanel(routeVersion));
  sections.append(quarkSettingsPanel(routeVersion));
  const descriptions = { sources: ['影视源', '填写 AppleCMS JSON 接口；搜索时只查询启用的源。', 'api'], subscriptions: ['影视源订阅', '填写 api_site JSON 配置订阅地址，按源标识合并。启用后服务端定期更新，也可立即手动更新。', 'url'], liveSources: ['电视直播源', '填写 M3U / M3U8 频道列表地址；频道及线路由服务端读取，播放时可手动切换。', 'url'], platforms: ['平台入口', '首页展示的视频平台链接，不作为聚合搜索源。', 'url'], parsers: ['解析线路', '填写带 ?url= 等参数的视频解析地址前缀，也支持 {url} 占位符。', 'url'] };
  for (const [kind, [title, description, urlKey]] of Object.entries(descriptions)) {
    if (kind === 'liveSources' && managedIptv()) {
      const panel = settingsSection('IPTV 频道管理', '电视直播唯一来源 · 自动同步');
      panel.append(node('p', draft.liveSources[0].url, 'muted'),
        node('p', '在 IPTV 频道管理中调整频道和分组。映家会自动更新，服务暂时离线时保留上次同步的列表。', 'muted'));
      if (tvMode) {
        const label = node('label', '开机恢复上次直播频道', 'display-option');
        const resume = node('input'); resume.type = 'checkbox'; resume.checked = iptvResumeEnabled();
        resume.setAttribute('aria-label', label.textContent);
        resume.addEventListener('change', () => {
          try { localStorage.setItem(iptvKeys.resume, resume.checked ? '1' : '0'); }
          catch { resume.checked = false; notify('本机无法保存开机设置', true); }
        });
        label.prepend(resume); panel.append(label, node('p', '仅限本机，启动映家时打开最近观看的频道。', 'muted'));
      }
      sections.append(panel); continue;
    }
    const panel = settingsSection(title, `${draft[kind].length} 项配置 · 按需新增、编辑与排序`);
    const heading = node('div', undefined, 'section-heading'); heading.append(button('＋ 添加', () => { draft[kind].push({ id: `${kind.slice(0, -1)}-${Date.now()}`, name: '', [urlKey]: '', enabled: true, ...(kind === 'platforms' ? { category: '视频' } : {}) }); drawRows(); }, 'button small'));
    panel.append(heading, node('p', description, 'muted'));
    const list = node('div', undefined, 'config-list'); panel.append(list);
    const drawRows = () => {
      panel.querySelector('.settings-summary-info').textContent = `${draft[kind].length} 项配置 · 按需新增、编辑与排序`;
      list.replaceChildren();
      if (!draft[kind].length) { list.append(node('p', '暂无配置，点击添加或导入配置。', 'muted')); return; }
      draft[kind].forEach((item, index) => {
        const row = node('div', undefined, 'config-row'); row.dataset.focusScope = `${kind}:${item.id}`; const fields = node('div', undefined, 'config-fields');
        for (const [key, caption] of [['id', '唯一标识'], ['name', '显示名称'], [urlKey, '地址'], ...(kind === 'platforms' ? [['category', '分类']] : [])]) {
          const label = node('label', caption, 'config-field'); const input = node('input'); input.value = item[key] || ''; input.setAttribute('aria-label', `${title} ${index + 1} ${caption}`); input.addEventListener('input', () => { item[key] = input.value.trim(); }); label.append(input); fields.append(label);
        }
        const controls = node('div', undefined, 'config-controls'); const enabled = node('label', '启用'); const checkbox = node('input'); checkbox.type = 'checkbox'; checkbox.checked = item.enabled !== false; checkbox.setAttribute('aria-label', `启用 ${item.name || '新配置'}`); checkbox.addEventListener('change', () => { item.enabled = checkbox.checked; }); enabled.prepend(checkbox); controls.append(enabled);
        const up = button('↑ 上移', () => { [draft[kind][index - 1], draft[kind][index]] = [draft[kind][index], draft[kind][index - 1]]; drawRows(); }, 'button subtle small'); up.disabled = index === 0;
        const down = button('↓ 下移', () => { [draft[kind][index + 1], draft[kind][index]] = [draft[kind][index], draft[kind][index + 1]]; drawRows(); }, 'button subtle small'); down.disabled = index === draft[kind].length - 1;
        controls.append(up, down, button('删除', () => { draft[kind].splice(index, 1); drawRows(); }, 'button subtle small danger')); row.append(fields, controls); list.append(row);
      });
    };
    drawRows(); sections.append(panel);
  }
  const credits = node('section', undefined, 'settings-note');
  credits.append(node('h3', '关于数据来源'));
  const tmdbLink = externalLink('', 'https://www.themoviedb.org', 'rating-search');
  const logo = node('img'); logo.alt = 'TMDB'; logo.loading = 'lazy'; logo.width = 72; logo.referrerPolicy = 'no-referrer';
  logo.src = 'https://www.themoviedb.org/assets/v4/logos/v2/blue_short-8e7b30f73a4020692ccca9c88bafe5dcb6f8a62a4c6bc55cd9ba82bb2cd95f6c.svg';
  tmdbLink.append(logo);
  credits.append(tmdbLink, node('p', 'This product uses the TMDB API but is not endorsed or certified by TMDB.'), node('span', '奈飞片库的上架数据由 '),
    externalLink('JustWatch', 'https://www.justwatch.com/', 'rating-search'), node('span', ' 提供。'));
  page.append(credits);
  content.replaceChildren(page);
  watchQuarkCatalogStatus(() => stamp === routeVersion && location.hash.split('?')[0] === '#settings' && content.contains(catalogStatus.panel), catalogStatus.draw);
}

function updateSourceStatus() {
  $('#source-status').textContent = `${config.sources.filter(source => source.enabled !== false).length} 个影视源`;
}

async function renderRoute(openingDetail = false) {
  if ($('#app-view').hidden) return;
  const previous = activeTab;
  rememberTab();
  activeTab = lastContentFocus = undefined;
  reloadLiveList = undefined;
  liveRemote?.remember();
  liveRemote?.clear(); liveRemote = undefined;
  tvNumberEdit?.close(false);
  tvQuarkPicker?.close(false);
  quarkCatalogWatch?.abort();
  const hash = location.hash;
  const [view, rawQuery = ''] = hash.slice(1).split('?'); const params = new URLSearchParams(rawQuery);
  const isDetail = view === 'detail' || view === 'quark-detail';
  const owner = isDetail ? history.state?.tab || (view === 'quark-detail' ? 'quark' : '') : view || 'home';
  const tabName = Object.hasOwn(tabLabels, owner) ? owner : '';
  const saved = tabMemory.get(tabName);
  const restoring = isDetail && !openingDetail && (Boolean(history.state?.tab) || saved?.detail?.hash === hash);
  const returning = !isDetail && saved?.list.hash === hash && (previous !== saved || Boolean(previous.detail));
  const cachedHome = homePage;
  const returningHome = returning && tabName === 'home' && cachedHome?.hash === hash && cachedHome.resourceVersion === resourceVersion;
  const cachedQuark = quarkLibraryPage;
  const returningToQuark = returning && tabName === 'quark' && cachedQuark?.hash === hash && cachedQuark.resourceVersion === resourceVersion && cachedQuark.loaded();
  if (tvMode && !returningHome && !returningToQuark && (!tvFocusHistory.has(location.hash) || document.activeElement?.closest('.browse-filters,.browse-controls,.quark-filter-tags'))) {
    const active = document.activeElement;
    if (content.contains(active) && active.matches('select,input,textarea,.quark-filter-tag[aria-pressed]')) {
      tvFocusHistory.set(location.hash, { key: tvFocusKey(active), index: tvControls(content).indexOf(active), editingFilters: Boolean(active.closest('.tv-filter-panel')) });
    }
    else window.scrollTo(0, 0);
  }
  tvRoutePending = tvMode;
  const stamp = ++routeVersion; void stopPlayer(); detail = null; detailTarget = null;
  const titles = { home: '首页', search: '搜索影片', favorites: '我的收藏', quark: '夸克影院', 'quark-detail': '夸克影片', history: '观看记录', settings: '资源设置', detail: '影片详情', link: '链接播放', live: '电视直播' };
  const selectedView = titles[view] ? view : 'home'; $('#page-title').textContent = titles[selectedView]; document.title = `${titles[selectedView]} · 映家`;
  const categoryCount = $('#quark-catalog-count');
  categoryCount.hidden = selectedView !== 'quark';
  if (selectedView === 'quark') {
    categoryCount.textContent = '正在读取收录数量…';
    watchQuarkCatalogStatus(() => stamp === routeVersion && hash === location.hash, (data, failed) => {
      const label = data ? `${quarkCatalogCountLabel(data)}${failed ? ' · 暂未更新' : ''}` : '收录数量暂不可用';
      if (categoryCount.textContent !== label) categoryCount.textContent = label;
    });
  }
  document.querySelectorAll('nav a').forEach(link => { const active = link.dataset.view === (tabName || selectedView); link.classList.toggle('active', active); if (active) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current'); });
  content.setAttribute('aria-busy', 'true');
  content.replaceChildren(node('div', '正在加载…', 'loading'));
  try {
    const needsState = ['home', 'favorites', 'history', 'detail', 'quark-detail', 'settings'].includes(selectedView) || selectedView === 'link' && params.get('resume') === '1';
    const statePromise = needsState ? historyQueue.catch(error => console.warn('等待记录保存时失败', error)).then(() => api('/api/state')).catch(error => { if (stamp === routeVersion) notify(`共享记录暂时未同步：${error.message}`, true); return null; }) : Promise.resolve(null);
    const latestConfig = await api('/api/config');
    if (stamp !== routeVersion) return;
    applyConfig(latestConfig); updateSourceStatus();
    if (stamp !== routeVersion) return;
    if (tabName) {
      const listHash = isDetail ? history.state?.list ?? `#${tabName}` : hash;
      const tab = tabMemory.get(tabName);
      activeTab = tab?.list.hash === listHash ? tab : { name: tabName, list: { hash: listHash } };
      if (isDetail) {
        if (!restoring || activeTab.detail?.hash !== hash) activeTab.detail = { hash };
      } else delete activeTab.detail;
      tabMemory.set(tabName, activeTab);
    }
    if (selectedView !== 'home') { const latestState = await statePromise; if (stamp !== routeVersion) return; if (latestState) library = latestState; }
    if (selectedView === 'home' && params.get('category') === 'adult' && !config.showAdult) { leaveAdultScreen(); return; }
    if (returningHome && homePage === cachedHome && cachedHome.resourceVersion === resourceVersion) {
      cachedHome.restore(stamp, statePromise);
      restoreTab(activeTab.list, cachedHome.focus);
    }
    else if (selectedView === 'home') await renderHome(params.get('category') || 'movie', params.get('source') || '', stamp, statePromise, { genre: params.get('genre'), year: params.get('year'), country: params.get('country'), platform: params.get('platform'), sort: params.get('sort') });
    else if (selectedView === 'quark') {
      if (returningToQuark && quarkLibraryPage === cachedQuark && cachedQuark.resourceVersion === resourceVersion) {
        cachedQuark.restore(stamp);
        restoreTab(activeTab.list, cachedQuark.focus);
      } else await renderQuarkLibrary(params, stamp);
    }
    else if (selectedView === 'quark-detail') await openQuarkDetail(params.get('id') || '', stamp, restoring);
    else if (selectedView === 'favorites' || selectedView === 'history') renderLibrary(selectedView);
    else if (selectedView === 'settings') renderSettings();
    else if (selectedView === 'search') await renderSearch(params.get('q') || '', stamp);
    else if (selectedView === 'detail') await openDetail(params.get('source') || '', params.get('id') || '', stamp, restoring);
    else if (selectedView === 'link') openLink(params.get('url') || '', params.get('resume') === '1');
    else if (selectedView === 'live') await renderLive(params, stamp);
    if (stamp === routeVersion && activeTab) {
      if (restoring) restoreTab(activeTab.detail);
      else if (returning && !returningHome && !returningToQuark) restoreTab(activeTab.list);
    }
  } catch (error) {
    if (stamp !== routeVersion) return;
    if (error.adultHidden) leaveAdultScreen();
    else content.replaceChildren(empty('暂时无法打开', error.message, button(activeTab?.detail ? tabLabels[activeTab.name] : '返回首页', activeTab?.detail ? returnToList : () => goto('home'))));
  }
  finally { if (stamp === routeVersion) { content.setAttribute('aria-busy', 'false'); if (tvRoutePending || tvMode && document.activeElement === document.body) tvFocusRoute(true); } }
}

// Some TV boxes ship an IME which opens over the WebView but ignores the D-pad.
// Keep input in the original masked field and submit through the existing form.
function createTvPasswordPad() {
  const view = $('#login-view'), form = $('#login-form'), input = $('#password');
  const submit = $('button[type="submit"]', form), error = $('#login-error');
  const side = node('div', undefined, 'tv-login-side');
  const toggle = button('', () => mode(input.readOnly ? 'system' : 'pad'), 'button subtle');
  toggle.id = 'tv-input-toggle';
  const pad = node('section'); pad.id = 'tv-password-pad'; pad.hidden = true;
  pad.setAttribute('aria-label', '遥控键盘');
  const heading = node('div', undefined, 'tv-pad-heading');
  heading.append(node('strong', '遥控键盘'), node('span', '方向键选择 · 确定输入 · 返回收起'));
  const keys = node('div', undefined, 'tv-pad-keys');
  pad.append(heading, keys);
  side.append(form, toggle);
  view.append(side, pad);
  let uppercase = false, symbols = false;
  const letters = '1234567890qwertyuiopasdfghjkl.zxcvbnm-_@';
  const special = '!@#$%^&*()-_=+[]{};:' + "'\"\\|,.<>/?" + '`~，。？！：（）、';
  function edit(value) {
    if (submit.disabled) return;
    input.value = value;
    error.textContent = '';
  }
  const chars = Array.from(letters, () => {
    const key = button('', () => edit(input.value + key.textContent), 'tv-key');
    keys.append(key);
    return key;
  });
  const shift = button('', () => { uppercase = !uppercase; symbols = false; labels(); }, 'tv-key');
  const change = button('', () => { symbols = !symbols; labels(); }, 'tv-key');
  const space = button('空格', () => edit(input.value + ' '), 'tv-key');
  const erase = button('删除', () => edit(Array.from(input.value).slice(0, -1).join('')), 'tv-key');
  const login = button('登录', () => submit.click(), 'tv-key tv-key-login');
  keys.append(shift, change, space, erase, login);
  function labels() {
    const layout = symbols ? special : uppercase ? letters.toUpperCase() : letters;
    chars.forEach((key, index) => { key.textContent = layout[index]; });
    shift.textContent = uppercase ? '小写' : '大写';
    change.textContent = symbols ? '字母' : '符号';
  }
  function mode(name) {
    const open = name === 'pad';
    input.readOnly = name !== 'system';
    input.placeholder = open ? '用右侧键盘输入' : input.readOnly ? '按确定打开遥控键盘' : '';
    toggle.textContent = input.readOnly ? '切换到系统输入法' : '使用遥控键盘';
    view.classList.toggle('tv-pad-open', open);
    pad.hidden = !open;
    submit.hidden = open;
    if (open) labels();
    (open ? chars[0] : input).focus({ preventScroll: true });
  }
  function close() {
    if (pad.hidden) return false;
    mode('closed');
    return true;
  }
  input.addEventListener('click', () => { if (input.readOnly) mode('pad'); });
  view.addEventListener('keydown', event => {
    const { key, target } = event;
    if (key === 'Escape' && close()) { event.preventDefault(); return; }
    if (target === input && input.readOnly && key === 'Enter') {
      event.preventDefault(); mode('pad'); return;
    }
    if (pad.hidden) return;
    if (key === 'Backspace') { event.preventDefault(); erase.click(); return; }
    if (key === 'Enter' && event.repeat) { event.preventDefault(); return; }
    if (!/^Arrow/.test(key)) return;
    event.preventDefault();
    const index = Array.prototype.indexOf.call(keys.children, target);
    if (index < 0) {
      if (key === 'ArrowRight') chars[0].focus();
      return;
    }
    const actions = index >= 40;
    const column = actions ? (index - 40) * 2 : index % 10;
    if (key === 'ArrowLeft' && !column) { toggle.focus(); return; }
    let next = index;
    if (key === 'ArrowLeft') next--;
    if (key === 'ArrowRight' && column < (actions ? 8 : 9)) next++;
    if (key === 'ArrowUp' && index >= 10) next = actions ? 30 + column : index - 10;
    if (key === 'ArrowDown' && !actions) next = index < 30 ? index + 10 : 40 + Math.floor(column / 2);
    keys.children[next].focus();
  });
  return {
    show() {
      uppercase = symbols = false;
      mode(haquProjector || /\bVIPVideoRemotePad\b/.test(navigator.userAgent) ? 'pad' : 'system');
    },
    retry() { (pad.hidden ? input : erase).focus({ preventScroll: true }); },
    close
  };
}
let tvPasswordPad;
if (tvMode) $('#password').removeAttribute('autofocus');

function showLogin() {
  reloadLiveList = undefined;
  liveRemote?.clear(); liveRemote = undefined;
  tvNumberEdit?.close(false);
  tvQuarkPicker?.close(false);
  quarkCatalogWatch?.abort();
  resourceSnapshots.clear();
  clearLiveDirectory();
  clearTabMemory();
  lastSearch = { q: '', groups: [] };
  detail = detailTarget = openingItem = null;
  if (!$('#app-view').hidden) history.replaceState(null, '', '#home');
  routeVersion++; void stopPlayer(); $('#app-view').hidden = true; $('#login-view').hidden = false;
  if (tvMode) {
    tvPasswordPad ||= createTvPasswordPad();
    tvPasswordPad.show();
  } else $('#password').focus({ preventScroll: true });
}

async function boot() {
  const auth = await api('/api/auth');
  if (!auth.authenticated) { showLogin(); return; }
  if (tvMode && !location.hash && iptvResumeEnabled()) {
    const last = iptvSavedIds(iptvKeys.recent)[0];
    if (last) history.replaceState(null, '', '#live?id=' + encodeURIComponent(last));
  }
  $('#login-view').hidden = true; $('#app-view').hidden = false; updateSourceStatus(); await renderRoute();
}

$('#login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const submit = $('button[type="submit"]', event.currentTarget);
  if (submit.disabled) return;
  if (!$('#password').value) { $('#login-error').textContent = '请先输入家庭访问密码'; return; }
  submit.disabled = true; $('#login-error').textContent = '';
  try { await api('/api/auth/login', { method: 'POST', body: { password: $('#password').value } }); $('#password').value = ''; await boot(); }
  catch (error) {
    $('#login-error').textContent = error.message;
    if (tvMode && tvPasswordPad) tvPasswordPad.retry();
    else $('#password').focus({ preventScroll: true });
  }
  finally { submit.disabled = false; }
});
$('#logout').addEventListener('click', async () => {
  try { await stopPlayer(); await api('/api/auth/logout', { method: 'POST', body: {} }); library = { favorites: [], history: [] }; showLogin(); }
  catch (error) { notify(error.message, true); }
});
$('nav a[href="#live"]').addEventListener('click', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  if (liveRemote && location.hash.split('?')[0] === '#live') {
    event.preventDefault();
    if (tvMode) liveRemote.focusList();
    return;
  }
  if (homePage?.page.isConnected) {
    const origin = homePage.page.querySelector('.category-tabs .selected') || homePage.page.querySelector('button');
    if (origin) lastContentFocus = origin;
  }
});
for (const link of document.querySelectorAll('nav a[data-view]')) link.addEventListener('click', event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.defaultPrevented) return;
  const tab = tabMemory.get(link.dataset.view);
  if (!tab) return;
  if (tab === activeTab && !tab.detail) return;
  event.preventDefault();
  if (tab !== activeTab && tab.detail) {
    const state = { tab: tab.name, list: tab.list.hash };
    if (location.hash === tab.detail.hash) history.replaceState(state, '', tab.detail.hash);
    else history.pushState(state, '', tab.detail.hash);
    void renderRoute();
  } else location.hash = tab.list.hash;
});
window.addEventListener('hashchange', () => void renderRoute());
window.addEventListener('scroll', () => quarkLibraryPage?.updateBackToTop(), { passive: true });
window.addEventListener('resize', () => {
  quarkLibraryPage?.resize();
  quarkLibraryPage?.updateBackToTop();
  player?.alignSubtitleMenu?.();
}, { passive: true });
if (typeof ResizeObserver === 'function') {
  let previousWidth;
  new ResizeObserver(([entry]) => {
    const width = entry.contentRect.width;
    if (width === previousWidth) return;
    previousWidth = width;
    quarkLibraryPage?.resize();
    quarkLibraryPage?.updateBackToTop();
  }).observe(content);
}
// A number field must be escapable even when the remote has no digit keys.
// Edit a preview, with the original input unchanged until confirmation.
function editTvNumber(input) {
  const preview = input.cloneNode();
  preview.value = input.value;
  const shade = node('div', undefined, 'tv-quark-picker tv-choice-dialog tv-number-dialog');
  const title = '调整' + (input.getAttribute('aria-label') || '数值');
  shade.setAttribute('role', 'dialog'); shade.setAttribute('aria-modal', 'true'); shade.setAttribute('aria-label', title);
  const panel = node('section'), value = node('output', input.value || '0');
  const save = button('确定', () => close(true), 'button primary');
  panel.append(node('strong', title), value, node('p', '↑ ↓ 微调　← → 快调　确定应用　返回取消'), save);
  shade.addEventListener('click', event => { if (event.target === shade) close(false); });
  shade.append(panel);
  function close(apply) {
    tvNumberEdit = undefined; shade.remove();
    if (!input.isConnected || input.disabled) return;
    tvAim(input);
    if (apply && input.value !== preview.value) {
      input.value = preview.value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  function keydown(event) {
    event.preventDefault(); event.stopPropagation();
    if (['Escape', 'BrowserBack', 'GoBack', 'Backspace'].includes(event.key)) return close(false);
    if (['Enter', 'Select', ' '].includes(event.key) && !event.repeat) return close(true);
    if (!/^Arrow/.test(event.key)) return;
    const steps = /Left|Right/.test(event.key) ? 10 : 1;
    if (/Up|Right/.test(event.key)) preview.stepUp(steps); else preview.stepDown(steps);
    value.textContent = preview.value;
  }
  tvNumberEdit = { input, close, keydown };
  document.body.append(shade); save.focus({ preventScroll: true });
}
window.__vipTvBack = function () {
  if (tvNumberEdit) { tvNumberEdit.close(false); return true; }
  if (tvQuarkPicker) { tvQuarkPicker.close(); return true; }
  if (!$('#login-view').hidden && tvPasswordPad?.close()) return true;
  if (!tvMode || $('#app-view').hidden) return false;
  if (tvPlayerBack()) return true;
  if (document.fullscreenElement) return false;
  const filters = $('.tv-filter-toggle[aria-expanded="true"]', content);
  if (filters) { filters.click(); return true; }
  const settings = document.activeElement?.closest('details.settings-section[open]');
  if (settings) { settings.open = false; $('summary', settings).focus(); return true; }
  if (activeTab?.detail || location.hash.startsWith('#quark-detail')) returnToList();
  else if (location.hash.startsWith('#detail') && history.length > 1) history.back();
  else if (location.hash && location.hash.split('?')[0] !== '#home') location.hash = tabMemory.get('home')?.list.hash ?? '#home';
  else return false;
  return true;
};
window.addEventListener('keydown', event => {
  const current = player, target = event.target;
  if (tvNumberEdit) { tvNumberEdit.keydown(event); return; }
  if (tvQuarkPicker) { tvQuarkPicker.keydown(event); return; }
  if (tvMode && liveRemote?.keydown(event)) return;
  if ((current?.fullFilmControls || document.fullscreenElement?.classList.contains('player-frame')) && target instanceof Element && (event.key === 'Tab' || /^Media/.test(event.key) || tvMode && target === document.body && /^Arrow/.test(event.key) || $('#player-host')?.contains(target))) current.showFilmControls?.(true);
  if (tvMode && !event.defaultPrevented && !event.altKey && !event.ctrlKey && !event.metaKey && !event.isComposing && target instanceof Element) {
    const confirm = ['Enter', 'Select', ' '].includes(event.key);
    if (confirm && target.matches('select')) {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) openTvPicker(target);
      return;
    }
    if (tvPlayerKey(event, current, target)) return;
    if (confirm && target.matches('.sidebar nav a') && target.hash === location.hash) { event.preventDefault(); tvFocusRoute(true); return; }
    if (confirm && target.matches('.tv-quark-trigger,input[type="checkbox"],input[type="radio"]') ||
        event.key === 'Select' && target.matches('button,a[href],summary,input[type="submit"],input[type="file"]')) {
      event.preventDefault();
      if (!event.repeat) target.click();
      return;
    }
    if (target.matches('.tv-filter-panel select') && (/^Arrow/.test(event.key) || event.key === 'Escape')) {
      event.preventDefault();
      if (event.key === 'Escape') window.__vipTvBack();
      else moveTvFocus(event.key, target);
      return;
    }
    if (target.matches('input[type="number"]') && confirm) {
      event.preventDefault();
      if (!event.repeat) editTvNumber(target);
      return;
    }
    if (target.matches('textarea')) {
      if (event.key === 'ArrowUp' && target.selectionStart === 0 || event.key === 'ArrowDown' && target.selectionEnd === target.value.length) { event.preventDefault(); moveTvFocus(event.key, target); }
      return;
    }
    const textEntry = target.matches('input:not([type]),input[type="text"],input[type="url"],input[type="search"],input[type="password"]');
    if (target.isContentEditable) return;
    if (textEntry) {
      if (['Enter', ' ', 'Escape', 'Backspace'].includes(event.key)) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        const edge = event.key === 'ArrowLeft' ? 0 : target.value.length;
        if (target.selectionStart !== edge || target.selectionEnd !== edge) return;
      }
    }
    if (current?.video && (target === current.video || /^Media(?:Play|Pause|PlayPause|FastForward|Rewind)$/.test(event.key))) {
      if (confirm && event.repeat) { event.preventDefault(); return; }
      if (confirm || ['MediaPlay', 'MediaPause', 'MediaPlayPause'].includes(event.key)) {
        event.preventDefault(); event.stopPropagation(); if (event.key === 'MediaPause' || event.key !== 'MediaPlay' && !playbackPaused(current)) pauseVideo(current); else resumeVideo(current); return;
      }
      if (['ArrowLeft', 'ArrowRight', 'MediaFastForward', 'MediaRewind'].includes(event.key)) { event.preventDefault(); event.stopPropagation(); seekVideo(current, ['ArrowRight', 'MediaFastForward'].includes(event.key) ? 10 : -10); return; }
    }
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) { event.preventDefault(); moveTvFocus(event.key, target); return; }
    if (['Escape', 'BrowserBack', 'GoBack'].includes(event.key)) {
      if (document.fullscreenElement) { if (event.key !== 'Escape') { event.preventDefault(); void document.exitFullscreen().catch(error => notify(error.message, true)); } return; }
      if (window.__vipTvBack()) event.preventDefault();
    }
    return;
  }
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || !current?.video || !(target instanceof Element) || !$('#player-host')?.contains(target) || target.matches('input,textarea,select') || target.closest('[contenteditable="true"]')) return;
  if (current.fullFilmControls && target === current.video && [' ', 'Enter', 'MediaPlayPause', 'MediaPlay', 'MediaPause'].includes(event.key)) {
    event.preventDefault(); if (event.key === 'MediaPause' || event.key !== 'MediaPlay' && !playbackPaused(current)) pauseVideo(current); else resumeVideo(current);
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); seekVideo(current, event.key === 'ArrowRight' ? 10 : -10); }
  else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    const controls = [...$('#player-host').querySelectorAll('button,a[href],video[controls],select,input')].filter(element => !element.disabled && element.getClientRects().length);
    const index = controls.indexOf(target), direction = event.key === 'ArrowDown' ? 1 : -1;
    if (controls.length) { event.preventDefault(); controls[(index + direction + controls.length) % controls.length].focus(); }
  }
}, true);
$('.skip-link').addEventListener('click', event => { event.preventDefault(); content.focus({ preventScroll: true }); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden && player) void saveHistory(player);
  else if (!document.hidden && !$('#app-view').hidden) {
    const stamp = routeVersion;
    void api('/api/config').then(next => {
      if (stamp !== routeVersion) return;
      const previousVersion = resourceVersion;
      const liveChanged = JSON.stringify(config.liveSources) !== JSON.stringify(next.liveSources);
      const wasManaged = managedIptv();
      const changed = Boolean(config.showAdult) !== Boolean(next.showAdult);
      if (applyConfig(next)) return;
      updateSourceStatus();
      const view = location.hash.split('?')[0] || '#home';
      // Changing sources invalidates the current progressive request. Restart
      // only the affected list and keep any playing live stream mounted.
      if (!player && (changed && view !== '#detail' ||
          previousVersion !== resourceVersion && (view === '#home' || view === '#search'))) void renderRoute();
      else if (liveChanged && view === '#live' && wasManaged !== managedIptv()) void renderRoute();
      else if (liveChanged) reloadLiveList?.();
    }).catch(error => notify(`显示设置未同步：${error.message}`, true));
  }
});
window.addEventListener('pagehide', () => {
  if (!player) return;
  const current = player;
  playVersion++; player = null;
  // Detaching HLS resets currentTime, duration and readyState synchronously.
  void saveHistory(current, false, false, true);
  current.clearFilmControls?.();
  clearInterval(current.timer); clearInterval(current.danmakuTimer); clearTimeout(current.loadTimer); clearTimeout(current.stallTimer); clearDanmaku(current);
  if (hls) { hls.destroy(); hls = null; }
  current.video?.pause();
  if (!current.transcodePause || current.transcodePause.error) void stopTranscode(current.transcodeId, true); current.transcodeId = null;
});
window.addEventListener('pageshow', event => { if (event.persisted && !$('#app-view')?.hidden) void renderRoute(); });
void boot().catch(error => { showLogin(); $('#login-error').textContent = error.message; });
