import test from 'node:test';
import assert from 'node:assert/strict';
import {
  recoverMojibakeBytes,
  isCruftScriptUrl,
  isCruftInlineScript,
  isBotChallengeHtml,
  extractInlineScripts,
  collectFromUrl,
} from '../../app.js';
import { buildDisplayContextPack } from '../src/ui_context_pack.mjs';
import { DomEventGraph } from '../src/dom_event_graph.mjs';

test('app.js recovers charset-less UTF-8/CP1252 mojibake, filters cruft/nomodule, and resolves importmaps', async () => {
  const utf8 = Buffer.from('const sep = "·"; // dash — ok', 'utf8');
  const mojibake = Buffer.from(new TextDecoder('windows-1252').decode(utf8), 'utf8');
  assert.equal(
    new TextDecoder('utf8').decode(recoverMojibakeBytes(mojibake, 'application/javascript')),
    'const sep = "·"; // dash — ok',
  );

  assert.equal(isCruftScriptUrl('https://www.googletagmanager.com/gtm.js'), true);
  assert.equal(isCruftScriptUrl('https://site.example/flags-1234abcd.js'), false);
  assert.equal(isCruftInlineScript('window.dataLayer=[]; gtag("config","G-123");'), true);
  assert.equal(isCruftInlineScript('document.getElementById("root").textContent="ok"; gtag("event","x");'), false);
  assert.equal(isBotChallengeHtml('<html><script>cf()</script>Just a moment...</html>', 403), true);

  const html = `<!doctype html><head>
    <script type="importmap">{"imports":{"app":"/mapped.js"}}</script>
    <script nomodule>window.legacyPolyfill = 1234567890;</script>
    <script>window.dataLayer=[]; gtag("config","G-123456789");</script>
    <script>window.startApp = function initDashboard(){ return 42; };</script>
  </head>`;
  const inlineAll = extractInlineScripts(html);
  assert.equal(inlineAll.length, 2, 'nomodule inline script skipped');
  const inlineClean = extractInlineScripts(html, { skipCruft: true });
  assert.equal(inlineClean.length, 1, 'cruft inline tracker skipped when skipCruft=true');
  assert.match(inlineClean[0].code, /initDashboard/);

  const collected = await collectFromUrl('https://app.example/', {
    browser: false,
    skipCruft: true,
    fetch: async (url) => {
      if (url === 'https://app.example/') return new Response(html, { headers: { 'content-type': 'text/html' } });
      if (url === 'https://app.example/mapped.js') return new Response(mojibake, { headers: { 'content-type': 'application/javascript' } });
      return new Response('', { status: 404 });
    },
  });
  const mapped = collected.assets.find((a) => a.path === 'mapped.js');
  assert.ok(mapped, 'importmap target discovered');
  assert.equal(mapped.code, 'const sep = "·"; // dash — ok');
});

test('ui_context_pack strips cookie/consent overlays and surfaces runtime_event_hooks', () => {
  const html = `<!doctype html><html><head><title>Trip Planner</title></head><body>
    <div id="onetrust-banner-sdk"><h2>We value your privacy</h2><button>Accept All Cookies</button><button>Reject All</button></div>
    <main><h1>Paris Itinerary</h1><button>Book Hotel</button><p>Explore charming neighborhoods.</p></main>
  </body></html>`;
  const pack = buildDisplayContextPack(html, {
    runtime_hooks: [
      { kind: 'listen', type: 'click', target: 'button', script: 'https://trip.example/assets/booking.js' },
      { kind: 'timeout', script: 'https://trip.example/assets/poll.js' },
    ],
  });
  assert.deepEqual(pack.headings, ['Paris Itinerary']);
  assert.deepEqual(pack.controls, ['Book Hotel']);
  assert.deepEqual(pack.runtime_event_hooks, ['click@button->booking.js', 'timeout->poll.js']);
});

test('DomEventGraph avoids auto-generated framework IDs in element selectors', () => {
  const html = '<button id=":r4a:" data-testid="save-trip" onclick="saveTrip()">Save</button>';
  const graph = new DomEventGraph({ html });
  const triggers = graph.triggersForSymbol('saveTrip');
  assert.equal(triggers.length, 1);
  assert.equal(triggers[0].selector, '[data-testid="save-trip"]');
});
