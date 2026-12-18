// This entry point itself must parse on Android WebView 66.
(function () {
  'use strict';
  var status = document.getElementById('boot-status');
  var login = document.getElementById('login-view');
  var app = document.getElementById('app-view');
  var observer = new MutationObserver(ready);
  var deadline = setTimeout(failed, 16000);
  function ready() {
    if (login.hidden && app.hidden) return;
    clearTimeout(deadline);
    observer.disconnect();
    status.remove();
  }
  function failed() {
    if (!login.hidden || !app.hidden || status.dataset.failed) return;
    status.dataset.failed = 'true';
    status.querySelector('p').textContent = '页面没有启动，请检查服务器连接或更新映家客户端。';
    status.querySelector('a').focus();
  }
  observer.observe(login, { attributes: true, attributeFilter: ['hidden'] });
  observer.observe(app, { attributes: true, attributeFilter: ['hidden'] });
  var modern = Object.hasOwn && Array.prototype.at && Element.prototype.replaceChildren;
  var script = document.createElement('script');
  if (modern) script.type = 'module';
  script.src = modern ? '/app.js?v=4' : '/app-legacy.js?v=4';
  script.onerror = failed;
  document.head.appendChild(script);
})();
