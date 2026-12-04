#!/usr/bin/env node
/**
 * Real multi-file Framework Compiler & Bundler (esbuild + @vue/compiler-sfc + svelte/compiler).
 *
 * Compiles real open-source React (JSX/TSX), Preact, Vue 3 (.vue SFC), Svelte (.svelte),
 * Lit (Web Components), and TypeScript/ESM web apps into BOTH:
 *   - Clean un-minified self-contained HTML5 bundle (orig_html)
 *   - Production minified self-contained HTML5 bundle (min_html_raw_css + min_js)
 *
 * Usage:
 *   node src/framework_bundler.mjs --input jobs.jsonl --output results.jsonl --concurrency 6
 */

import * as esbuild from 'esbuild';
import { parse as parseVue, compileScript as compileVueScript, compileTemplate as compileVueTemplate } from '@vue/compiler-sfc';
import { compile as compileSvelte } from 'svelte/compiler';
import fs from 'node:fs';
import path from 'node:path';

const ASSET_EXT_RE = /\.(?:svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|mp3|wav|ogg|mp4|webm)$/i;

function makePlugins(framework, collectedCss) {
  const vendorShim = {
    name: 'wdm-vendor-shim',
    setup(build) {
      const exactShims = {
        'react': `const m = window.__WDM_REACT__.React; module.exports = m;`,
        'react-dom': `const m = window.__WDM_REACT__.ReactDOM; module.exports = m;`,
        'react-dom/client': `const m = window.__WDM_REACT__.ReactDOMClient; module.exports = m;`,
        'react/jsx-runtime': `const m = window.__WDM_REACT__.JSXRuntime; module.exports = m;`,
        'react/jsx-dev-runtime': `const m = window.__WDM_REACT__.JSXRuntime; module.exports = m;`,
        'preact': `module.exports = window.__WDM_PREACT__.preact;`,
        'preact/hooks': `module.exports = window.__WDM_PREACT__.hooks;`,
        'preact/compat': `module.exports = window.__WDM_PREACT__.compat;`,
        'preact/jsx-runtime': `module.exports = window.__WDM_PREACT__.jsxRuntime;`,
        'vue': `module.exports = window.__WDM_VUE__;`,
        'svelte': `module.exports = window.__WDM_SVELTE__.svelte;`,
        'svelte/internal/client': `module.exports = window.__WDM_SVELTE__.client;`,
        'svelte/internal/disclose-version': `module.exports = {};`,
        'svelte/legacy': `module.exports = window.__WDM_SVELTE__.legacy;`,
        'svelte/store': `module.exports = window.__WDM_SVELTE__.store;`,
        'svelte/transition': `module.exports = window.__WDM_SVELTE__.transition;`,
        'svelte/motion': `module.exports = window.__WDM_SVELTE__.motion;`,
        'svelte/easing': `module.exports = window.__WDM_SVELTE__.easing;`,
        'lit': `module.exports = window.__WDM_LIT__.lit;`,
        'lit-element': `module.exports = window.__WDM_LIT__.lit;`,
        'lit-html': `module.exports = window.__WDM_LIT__.lit;`,
        'lit/directives/class-map.js': `module.exports = window.__WDM_LIT__.classMap;`,
        'lit/directives/style-map.js': `module.exports = window.__WDM_LIT__.styleMap;`,
        'lit/directives/repeat.js': `module.exports = window.__WDM_LIT__.repeat;`,
      };

      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (Object.prototype.hasOwnProperty.call(exactShims, args.path)) {
          return { path: args.path, namespace: 'wdm-vendor' };
        }
        return null;
      });
      build.onLoad({ filter: /.*/, namespace: 'wdm-vendor' }, (args) => ({
        contents: exactShims[args.path],
        loader: 'js',
      }));
    },
  };

  const cssCollect = {
    name: 'wdm-css-collect',
    setup(build) {
      build.onLoad({ filter: /\.css$/i }, async (args) => {
        try {
          const css = fs.readFileSync(args.path, 'utf8');
          if (css.length <= 24000) {
            collectedCss.push(css);
          }
        } catch {}
        return { contents: 'export default {};', loader: 'js' };
      });
    },
  };

  const assetStub = {
    name: 'wdm-asset-stub',
    setup(build) {
      build.onLoad({ filter: ASSET_EXT_RE }, () => ({
        contents: 'export default "data:image/gif;base64,R0lGODlhAQABAAAAACw=";',
        loader: 'js',
      }));
    },
  };

  const vuePlugin = {
    name: 'wdm-vue-sfc',
    setup(build) {
      build.onLoad({ filter: /\.vue$/i }, async (args) => {
        const src = fs.readFileSync(args.path, 'utf8');
        const id = path.basename(args.path).replace(/[^a-zA-Z0-9]/g, '_');
        const { descriptor, errors } = parseVue(src, { filename: args.path });
        if (errors && errors.length > 0) {
          throw new Error(`Vue parse error: ${errors[0].message}`);
        }
        for (const st of descriptor.styles || []) {
          if (st.content && st.content.trim() && (!st.lang || st.lang === 'css')) {
            collectedCss.push(st.content.trim());
          }
        }
        let scriptCode = 'const __sfc__ = {};';
        let loader = 'js';
        if (descriptor.script || descriptor.scriptSetup) {
          const compiled = compileVueScript(descriptor, { id, inlineTemplate: Boolean(descriptor.scriptSetup) });
          scriptCode = compiled.content.replace(/export\s+default\s+/, 'const __sfc__ = ');
          if ((descriptor.script?.lang || descriptor.scriptSetup?.lang) === 'ts') loader = 'ts';
        }
        let renderCode = '';
        if (descriptor.template && !descriptor.scriptSetup) {
          const tpl = compileVueTemplate({
            source: descriptor.template.content,
            filename: args.path,
            id,
          });
          renderCode = `${tpl.code}\n__sfc__.render = render;`;
        }
        return {
          contents: `${scriptCode}\n${renderCode}\nexport default __sfc__;\n`,
          loader,
          resolveDir: path.dirname(args.path),
        };
      });
    },
  };

  const sveltePlugin = {
    name: 'wdm-svelte-sfc',
    setup(build) {
      build.onLoad({ filter: /\.svelte$/i }, async (args) => {
        const src = fs.readFileSync(args.path, 'utf8');
        const compiled = compileSvelte(src, {
          filename: args.path,
          generate: 'client',
          css: 'external',
          dev: false,
          compatibility: { componentApi: 4 },
        });
        if (compiled.css && compiled.css.code) {
          collectedCss.push(compiled.css.code);
        }
        return {
          contents: compiled.js.code,
          loader: 'js',
          resolveDir: path.dirname(args.path),
        };
      });
    },
  };

  return [vendorShim, cssCollect, assetStub, vuePlugin, sveltePlugin];
}

function makeWrapperStdin(job) {
  const relEntry = './' + path.relative(job.resolve_dir, job.entry_path).replace(/\\/g, '/');
  if (job.mode === 'direct_entry') {
    return {
      contents: `import ${JSON.stringify(relEntry)};\n`,
      resolveDir: job.resolve_dir,
      loader: 'js',
    };
  }
  if (job.framework === 'react') {
    return {
      contents: `
import React from 'react';
import { createRoot } from 'react-dom/client';
import * as AppMod from ${JSON.stringify(relEntry)};
const AppComponent = AppMod.default || AppMod.App || Object.values(AppMod).find((v) => typeof v === 'function');
if (AppComponent) {
  const rootEl = document.getElementById('root') || document.getElementById('app') || document.body.firstElementChild;
  createRoot(rootEl).render(React.createElement(AppComponent));
}
`,
      resolveDir: job.resolve_dir,
      loader: 'js',
    };
  }
  if (job.framework === 'preact') {
    return {
      contents: `
import { h, render } from 'preact';
import * as AppMod from ${JSON.stringify(relEntry)};
const AppComponent = AppMod.default || AppMod.App || Object.values(AppMod).find((v) => typeof v === 'function');
if (AppComponent) {
  const rootEl = document.getElementById('root') || document.getElementById('app') || document.body.firstElementChild;
  render(h(AppComponent, null), rootEl);
}
`,
      resolveDir: job.resolve_dir,
      loader: 'js',
    };
  }
  if (job.framework === 'vue') {
    return {
      contents: `
import { createApp } from 'vue';
import AppComponent from ${JSON.stringify(relEntry)};
const rootEl = document.getElementById('app') || document.getElementById('root') || document.body.firstElementChild;
createApp(AppComponent).mount(rootEl);
`,
      resolveDir: job.resolve_dir,
      loader: 'js',
    };
  }
  if (job.framework === 'svelte') {
    return {
      contents: `
import { mount } from 'svelte';
import AppComponent from ${JSON.stringify(relEntry)};
const rootEl = document.getElementById('app') || document.getElementById('root') || document.body.firstElementChild;
mount(AppComponent, { target: rootEl });
`,
      resolveDir: job.resolve_dir,
      loader: 'js',
    };
  }
  return {
    contents: `import ${JSON.stringify(relEntry)};\n`,
    resolveDir: job.resolve_dir,
    loader: 'js',
  };
}

function vendorTagFor(framework) {
  const map = {
    react: '/vendor/react-bundle.js',
    preact: '/vendor/preact-bundle.js',
    vue: '/vendor/vue-bundle.js',
    svelte: '/vendor/svelte-bundle.js',
    lit: '/vendor/lit-bundle.js',
    alpine: '/vendor/alpine-bundle.js',
    htmx: '/vendor/htmx-bundle.js',
  };
  return map[framework] ? `<script src="${map[framework]}"></script>` : '';
}

async function bundleOne(job) {
  const collectedCss = [];
  if (job.extra_css) collectedCss.push(job.extra_css);
  const stdin = makeWrapperStdin(job);

  const commonOpts = {
    stdin,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    write: false,
    logLevel: 'silent',
    jsx: 'transform',
    jsxFactory: job.framework === 'preact' ? 'h' : 'React.createElement',
    jsxFragment: job.framework === 'preact' ? 'Fragment' : 'React.Fragment',
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.js': 'jsx', '.jsx': 'jsx', '.ts': 'ts', '.tsx': 'tsx', '.json': 'json' },
  };

  try {
    const cleanRes = await esbuild.build({
      ...commonOpts,
      minify: false,
      keepNames: true,
      plugins: makePlugins(job.framework, collectedCss),
    });
    const cleanJs = cleanRes.outputFiles?.[0]?.text || '';
    if (!cleanJs || cleanJs.length < 250 || cleanJs.length > 26000) {
      return { id: job.id, ok: false, reason: `clean_js_size=${cleanJs.length}` };
    }

    const dummyCss = [];
    const minRes = await esbuild.build({
      ...commonOpts,
      minify: true,
      plugins: makePlugins(job.framework, dummyCss),
    });
    const minJs = minRes.outputFiles?.[0]?.text || '';
    if (!minJs || minJs.length < 150) {
      return { id: job.id, ok: false, reason: 'empty_min_js' };
    }

    const uniqueCss = [...new Set(collectedCss.map((c) => c.trim()).filter(Boolean))].join('\n\n');
    if (uniqueCss.length > 22000) {
      return { id: job.id, ok: false, reason: `css_too_big=${uniqueCss.length}` };
    }

    const title = (job.title || 'Web App').replace(/[<>]/g, '');
    const vendorTag = vendorTagFor(job.framework);
    const bodyHtml = job.body_html || '<div id="root"></div>';
    const styleBlock = uniqueCss ? `\n  <style>\n${uniqueCss}\n  </style>` : '';
    const vendorBlock = vendorTag ? `\n  ${vendorTag}` : '';

    const origHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>${styleBlock}${vendorBlock}
</head>
<body>
  ${bodyHtml}
  <script>
${cleanJs.trim()}
  </script>
</body>
</html>`;

    const minBaseHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>${styleBlock}${vendorBlock}
</head>
<body>
  ${bodyHtml}
  <script>${minJs.trim()}</script>
</body>
</html>`;

    return {
      id: job.id,
      ok: true,
      orig_html: origHtml,
      min_base_html: minBaseHtml,
      clean_js_chars: cleanJs.length,
      min_js_chars: minJs.length,
      css_chars: uniqueCss.length,
    };
  } catch (err) {
    return { id: job.id, ok: false, reason: String(err.message || err).slice(0, 200) };
  }
}

async function main() {
  const args = process.argv.slice(2);
  let inputPath = null;
  let outputPath = null;
  let concurrency = 6;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--input') inputPath = args[++i];
    else if (args[i] === '--output') outputPath = args[++i];
    else if (args[i] === '--concurrency') concurrency = Math.max(1, parseInt(args[++i], 10) || 6);
  }
  const jobs = fs.readFileSync(inputPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const out = fs.createWriteStream(outputPath, { flags: 'w', encoding: 'utf8' });
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (idx < jobs.length) {
      const cur = jobs[idx++];
      const res = await bundleOne(cur);
      out.write(JSON.stringify(res) + '\n');
    }
  });
  await Promise.all(workers);
  out.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
