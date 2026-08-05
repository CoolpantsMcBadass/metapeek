// Copied from web/theme.js by tools/bundle.js. Edit that file, not this one.
'use strict';
// The web build's stand-in for the app's View > Appearance menu.
//
// This file is loaded from <head>, and deliberately so: it has to set the
// theme before the first paint, or a reader who has chosen dark gets a flash
// of light on every page load. That also rules out doing it inline, because
// the page's Content-Security-Policy is script-src 'self' and an inline
// script has no hash to match.
//
// Two states, not the app's three. "Match system" is the honest default for
// most software, and it is not the one this was asked for: the app defaults
// to light whatever the system says, and the page follows the app. Choosing
// dark here is a choice about this page, so it is remembered.

(function () {
  var KEY = 'metapeek.theme';
  var root = document.documentElement;

  function saved() {
    try {
      var v = localStorage.getItem(KEY);
      return v === 'dark' || v === 'light' ? v : null;
    } catch (err) {
      // Private browsing, or storage turned off. The preference simply does
      // not persist; it should never stop the page working.
      return null;
    }
  }

  function apply(theme) {
    root.setAttribute('data-theme', theme);
    var btn = document.getElementById('t-theme');
    if (!btn) return;
    var next = theme === 'dark' ? 'light' : 'dark';
    // Every other button on this bar names what it does rather than what it
    // is showing, so this one does too.
    btn.dataset.tip = 'Switch to ' + next;
    btn.setAttribute('aria-label', btn.dataset.tip);
    btn.setAttribute('aria-pressed', theme === 'dark' ? 'true' : 'false');
  }

  // index.html ships with data-theme="light", so with no stored choice there
  // is nothing to change and nothing flashes.
  var current = saved() || root.getAttribute('data-theme') || 'light';
  apply(current);

  document.addEventListener('DOMContentLoaded', function () {
    var btn = document.getElementById('t-theme');
    if (!btn) return;
    apply(current);
    btn.addEventListener('click', function () {
      current = current === 'dark' ? 'light' : 'dark';
      apply(current);
      try {
        localStorage.setItem(KEY, current);
      } catch (err) {
        /* Not worth telling anyone about: the theme still changed. */
      }
    });
  });
})();
