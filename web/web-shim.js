// Web build only (not part of the extension): lets the popup run as a normal
// website at the worker URL. Provides the few chrome.* APIs the popup uses,
// backed by localStorage, and opens it in full-page "tab mode".
(function () {
  'use strict';
  if (window.chrome && window.chrome.storage && window.chrome.storage.local) return; // real extension

  var PREFIX = 'sa:';
  var listeners = [];
  function read(k) { try { var v = localStorage.getItem(PREFIX + k); return v == null ? undefined : JSON.parse(v); } catch (e) { return undefined; } }
  function write(k, v) { try { localStorage.setItem(PREFIX + k, JSON.stringify(v)); } catch (e) { /* quota / private mode */ } }
  function allKeys() { var out = []; try { for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && k.indexOf(PREFIX) === 0) out.push(k.slice(PREFIX.length)); } } catch (e) {} return out; }
  function done(cb, val) { var p = Promise.resolve(val); if (typeof cb === 'function') setTimeout(function () { cb(val); }, 0); return p; }
  function fire(changes) { if (!Object.keys(changes).length) return; listeners.forEach(function (fn) { try { fn(changes, 'local'); } catch (e) {} }); }

  var local = {
    get: function (keys, cb) {
      if (typeof keys === 'function') { cb = keys; keys = null; }
      var out = {};
      if (keys == null) allKeys().forEach(function (k) { out[k] = read(k); });
      else if (typeof keys === 'string') { var v = read(keys); if (v !== undefined) out[keys] = v; }
      else if (Array.isArray(keys)) keys.forEach(function (k) { var v = read(k); if (v !== undefined) out[k] = v; });
      else Object.keys(keys).forEach(function (k) { var v = read(k); out[k] = v === undefined ? keys[k] : v; });
      return done(cb, out);
    },
    set: function (obj, cb) {
      var changes = {};
      Object.keys(obj || {}).forEach(function (k) { changes[k] = { oldValue: read(k), newValue: obj[k] }; write(k, obj[k]); });
      fire(changes);
      return done(cb);
    },
    remove: function (keys, cb) {
      var changes = {};
      (Array.isArray(keys) ? keys : [keys]).forEach(function (k) { changes[k] = { oldValue: read(k) }; try { localStorage.removeItem(PREFIX + k); } catch (e) {} });
      fire(changes);
      return done(cb);
    },
    clear: function (cb) { var ks = allKeys(); return local.remove(ks, cb); },
  };

  var noopEvent = { addListener: function () {}, removeListener: function () {} };
  window.chrome = window.chrome || {};
  window.chrome.storage = { local: local, onChanged: { addListener: function (fn) { listeners.push(fn); }, removeListener: function (fn) { listeners = listeners.filter(function (x) { return x !== fn; }); } } };
  window.chrome.runtime = {
    // Background tasks (price alerts, daily digest) need the extension; on the
    // web these just complete so the UI doesn't hang.
    sendMessage: function (msg, cb) { return done(cb, undefined); },
    onMessage: noopEvent,
    getURL: function (p) { return '/' + String(p || '').replace(/^\//, ''); },
    getManifest: function () { return { version: (window.__APP_VERSION__ || 'web') }; },
  };
  window.chrome.tabs = { create: function (o) { if (o && o.url) window.open(o.url, '_blank', 'noopener'); return done(); } };
  window.chrome.windows = { create: function (o, cb) { return done(cb); } };

  // Full-page layout (the popup's own "tab mode": centered card, full height).
  try {
    var u = new URL(location.href);
    if (u.searchParams.get('tab') !== '1') { u.searchParams.set('tab', '1'); history.replaceState(null, '', u.toString()); }
  } catch (e) {}
  // "Pin window" only makes sense inside the extension.
  var st = document.createElement('style');
  st.textContent = '#btn-pin-tab{display:none!important}';
  document.head.appendChild(st);
})();
