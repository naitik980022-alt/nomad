/* Nomad site behaviour — tabs, copy buttons, reveal-on-scroll, live bench.
   Vanilla JS, zero dependencies, like everything else Nomad ships. */
(function () {
  'use strict';

  /* footer year */
  document.querySelectorAll('[data-year]').forEach(function (el) {
    el.textContent = String(new Date().getFullYear());
  });

  /* mobile nav */
  var toggle = document.querySelector('.nav-toggle');
  var nav = document.querySelector('.mainnav');
  if (toggle && nav) {
    toggle.addEventListener('click', function () {
      var open = nav.classList.toggle('open');
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    nav.querySelectorAll('a').forEach(function (a) {
      a.addEventListener('click', function () { nav.classList.remove('open'); });
    });
  }

  /* code tabs */
  document.querySelectorAll('[data-tabs]').forEach(function (shell) {
    var buttons = shell.querySelectorAll('.tab-btn');
    var panels = shell.querySelectorAll('.tabpanel');
    buttons.forEach(function (btn) {
      btn.addEventListener('click', function () {
        buttons.forEach(function (b) { b.classList.remove('active'); b.setAttribute('aria-selected', 'false'); });
        panels.forEach(function (p) { p.classList.remove('active'); });
        btn.classList.add('active');
        btn.setAttribute('aria-selected', 'true');
        var panel = shell.querySelector('[data-panel="' + btn.getAttribute('data-tab') + '"]');
        if (panel) panel.classList.add('active');
      });
    });
  });

  /* copy buttons: <div class="codeblock"><button class="copy-btn">…<pre><code> */
  document.querySelectorAll('.copy-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var block = btn.closest('.codeblock');
      var code = block ? block.querySelector('pre') : null;
      if (!code) return;
      var text = code.innerText;
      function done() {
        var old = btn.textContent;
        btn.textContent = 'Copied ✓';
        setTimeout(function () { btn.textContent = old; }, 1600);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, done);
      } else {
        var ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); } catch (e) { /* clipboard unavailable */ }
        ta.remove(); done();
      }
    });
  });

  /* reveal on scroll */
  var revealEls = document.querySelectorAll('.reveal');
  if ('IntersectionObserver' in window && revealEls.length) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); }
      });
    }, { threshold: 0.12 });
    revealEls.forEach(function (el) { io.observe(el); });
  } else {
    revealEls.forEach(function (el) { el.classList.add('in'); });
  }

  /* benchmark bars: animate width to their data-width when visible */
  var bars = document.querySelectorAll('.bar-fill[data-width]');
  function setBars() {
    bars.forEach(function (bar) { bar.style.width = bar.getAttribute('data-width'); });
  }
  if ('IntersectionObserver' in window && bars.length) {
    var bio = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) { setBars(); bio.disconnect(); }
      });
    }, { threshold: 0.3 });
    var benchPanel = document.querySelector('.bench-panel');
    if (benchPanel) bio.observe(benchPanel);
  } else { setBars(); }

  /* animated counters: data-count="31" data-suffix="ms" */
  var counters = document.querySelectorAll('[data-count]');
  if ('IntersectionObserver' in window && counters.length) {
    var cio = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (!e.isIntersecting) return;
        cio.unobserve(e.target);
        var el = e.target;
        var target = parseFloat(el.getAttribute('data-count'));
        var suffix = el.getAttribute('data-suffix') || '';
        var prefix = el.getAttribute('data-prefix') || '';
        var start = null, dur = 900;
        function step(ts) {
          if (!start) start = ts;
          var p = Math.min((ts - start) / dur, 1);
          var eased = 1 - Math.pow(1 - p, 3);
          el.textContent = prefix + Math.round(target * eased) + suffix;
          if (p < 1) requestAnimationFrame(step);
        }
        requestAnimationFrame(step);
      });
    }, { threshold: 0.4 });
    counters.forEach(function (el) { cio.observe(el); });
  }

  /* docs sidebar: highlight the section currently in view */
  var sideLinks = document.querySelectorAll('.docs-side a[href^="#"]');
  if (sideLinks.length && 'IntersectionObserver' in window) {
    var byId = {};
    sideLinks.forEach(function (a) { byId[a.getAttribute('href').slice(1)] = a; });
    var dio = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting && byId[e.target.id]) {
          sideLinks.forEach(function (a) { a.classList.remove('active'); });
          byId[e.target.id].classList.add('active');
        }
      });
    }, { rootMargin: '-80px 0px -70% 0px' });
    Object.keys(byId).forEach(function (id) {
      var s = document.getElementById(id);
      if (s) dio.observe(s);
    });
  }

  /* ---------- live bench (runs in YOUR browser, right now) ----------
     Honest scope: this measures HTML parse + text extraction of a
     generated ~200-node page in the visitor's browser. Nomad's own
     engine numbers (in-process ~1ms, warm CLI ~31ms) are measured by
     `nomad bench` / `npm run bench` — see the methodology note. */
  var benchBtn = document.getElementById('run-bench');
  var benchOut = document.getElementById('live-bench-result');
  if (benchBtn && benchOut) {
    benchBtn.addEventListener('click', function () {
      var items = '';
      for (var i = 0; i < 60; i++) {
        items += '<li><a href="https://example.com/item/' + i + '">Item ' + i + '</a> — descriptive text for item ' + i + '.</li>';
      }
      var html = '<!doctype html><html><head><title>Fixture</title></head><body><main><h1>Fixture</h1><p>' +
        'A realistic paragraph. '.repeat(12) + '</p><ul>' + items + '</ul></main></body></html>';

      var samples = [];
      for (var run = 0; run < 20; run++) {
        var t0 = performance.now();
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
        var text = '';
        var node;
        while ((node = walker.nextNode())) text += node.nodeValue + ' ';
        var links = doc.querySelectorAll('a').length;
        samples.push(performance.now() - t0);
        if (run === 0 && (links !== 60 || text.indexOf('Item 59') === -1)) {
          benchOut.textContent = 'Bench hiccup — try again.';
          return;
        }
      }
      samples.sort(function (a, b) { return a - b; });
      var median = samples[Math.floor(samples.length / 2)];
      benchOut.innerHTML = 'Boot + parse in <b>your</b> browser: <b>' + median.toFixed(2) +
        ' ms</b> <span style="color:var(--muted)">(median of 20 · ~200-node page · parse + read links &amp; text)</span>';
    });
  }
})();
