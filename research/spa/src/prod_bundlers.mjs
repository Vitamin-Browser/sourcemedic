#!/usr/bin/env node
/**
 * Real-World Production Bundler, Compiler & Obfuscator Engine (Wave 4).
 *
 * Supports:
 *   1. Multi-file SPA bundling with 3rd-party deps (React, Preact, Vue 3, Svelte 5, SolidJS, Lit, TS)
 *      + Dart Sass (.scss/.sass) + universal icon/router/ecosystem vendor shims.
 *   2. Real production build/obfuscation toolchains:
 *      - webpack5_prod    : real Webpack 5 production bundle (__webpack_modules__, __webpack_require__)
 *      - babel_es5_terser : real @babel/core ES5 downleveling (_asyncToGenerator, _defineProperty, etc.) + terser
 *      - js_obfuscator    : real javascript-obfuscator (_0x... hex ids, rotated string arrays)
 *      - esbuild_prod     : real esbuild --bundle --minify + html-minifier-terser
 *
 * Modes:
 *   node src/prod_bundlers.mjs --mode spa-batch --input jobs.jsonl --output results.jsonl --concurrency 4
 *   node src/prod_bundlers.mjs --mode html-transform --input jobs.jsonl --output results.jsonl --concurrency 6
 */

import * as esbuild from 'esbuild';
import * as babel from '@babel/core';
import * as sass from 'sass';
import webpack from 'webpack';
import JavaScriptObfuscator from 'javascript-obfuscator';
import { minify as htmlMinify } from 'html-minifier-terser';
import { parse as parseVue, compileScript as compileVueScript, compileTemplate as compileVueTemplate } from '@vue/compiler-sfc';
import { compile as compileSvelte } from 'svelte/compiler';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const ASSET_EXT_RE = /\.(?:svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|mp3|wav|ogg|mp4|webm)$/i;

const VENDOR_SHIMS = {
  'react': 'module.exports = window.__WDM_REACT__.React;',
  'react-dom': 'module.exports = window.__WDM_REACT__.ReactDOM;',
  'react-dom/client': 'module.exports = window.__WDM_REACT__.ReactDOMClient;',
  'react/jsx-runtime': 'module.exports = window.__WDM_REACT__.JSXRuntime;',
  'react/jsx-dev-runtime': 'module.exports = window.__WDM_REACT__.JSXRuntime;',
  'preact': 'module.exports = window.__WDM_PREACT__.preact;',
  'preact/hooks': 'module.exports = window.__WDM_PREACT__.hooks;',
  'preact/compat': 'module.exports = window.__WDM_PREACT__.compat;',
  'preact/jsx-runtime': 'module.exports = window.__WDM_PREACT__.jsxRuntime;',
  'vue': 'module.exports = window.__WDM_VUE__;',
  'pinia': 'module.exports = window.__WDM_PINIA__;',
  'svelte': 'module.exports = window.__WDM_SVELTE__.svelte;',
  'svelte/internal/client': 'module.exports = window.__WDM_SVELTE__.client;',
  'svelte/internal/init-operations': 'module.exports = {};',
  'svelte/internal/disclose-version': 'module.exports = {};',
  'svelte/internal/flags/legacy': 'module.exports = {};',
  'svelte/legacy': 'module.exports = window.__WDM_SVELTE__.legacy;',
  'svelte/store': 'module.exports = window.__WDM_SVELTE__.store;',
  'svelte/transition': 'module.exports = window.__WDM_SVELTE__.transition;',
  'svelte/motion': 'module.exports = window.__WDM_SVELTE__.motion;',
  'svelte/easing': 'module.exports = window.__WDM_SVELTE__.easing;',
  'solid-js': 'module.exports = window.__WDM_SOLID__.solid;',
  'solid-js/web': 'module.exports = window.__WDM_SOLID__.web;',
  'solid-js/store': 'module.exports = window.__WDM_SOLID__.store;',
  'lit': 'module.exports = window.__WDM_LIT__.lit;',
  'lit-element': 'module.exports = window.__WDM_LIT__.lit;',
  'lit-html': 'module.exports = window.__WDM_LIT__.lit;',
  'lit/directives/class-map.js': 'module.exports = window.__WDM_LIT__.classMap;',
  'lit/directives/style-map.js': 'module.exports = window.__WDM_LIT__.styleMap;',
  'lit/directives/repeat.js': 'module.exports = window.__WDM_LIT__.repeat;',
  'zustand': 'module.exports = window.__WDM_DEPS__.zustand;',
  'zustand/middleware': 'module.exports = window.__WDM_DEPS__["zustand/middleware"];',
  'clsx': 'module.exports = window.__WDM_DEPS__.clsx;',
  'tailwind-merge': 'module.exports = window.__WDM_DEPS__["tailwind-merge"];',
  'classnames': 'module.exports = window.__WDM_DEPS__.classnames;',
  'immer': 'module.exports = window.__WDM_DEPS__.immer;',
  'mitt': 'module.exports = window.__WDM_DEPS__.mitt;',
  'date-fns': 'module.exports = window.__WDM_DEPS__["date-fns"];',
  'marked': 'module.exports = window.__WDM_DEPS__.marked;',
  'prismjs': 'module.exports = window.__WDM_DEPS__.prismjs;',
  'lodash-es': 'module.exports = window.__WDM_DEPS__["lodash-es"];',
  'lodash': 'module.exports = window.__WDM_DEPS__.lodash;',
  'lucide-react': 'module.exports = window.__WDM_DEPS__["lucide-react"];',
  'react-router-dom': 'module.exports = window.__WDM_DEPS__["react-router-dom"];',
  'react-router': 'module.exports = window.__WDM_DEPS__["react-router-dom"];',
  'chart.js': 'module.exports = window.__WDM_CHARTJS__;',
  'chart.js/auto': 'module.exports = window.__WDM_CHARTJS__;',
  'd3': 'module.exports = window.__WDM_D3__;',
  'leaflet': 'module.exports = window.__WDM_LEAFLET__;',
  'three': 'module.exports = window.__WDM_THREE__;',
};

function compileSassText(src, filePath) {
  try {
    const res = sass.compileString(src, {
      loadPaths: [path.dirname(filePath), path.dirname(path.dirname(filePath))],
      silenceDeprecations: ['legacy-js-api', 'import', 'global-builtin', 'color-functions', 'slash-div'],
    });
    return res.css || '';
  } catch {
    return '';
  }
}

function makeSpaPlugins(framework, collectedCss, usedVendors, repoDir) {
  const vendorShim = {
    name: 'wdm-spa-vendor-shim',
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (Object.prototype.hasOwnProperty.call(VENDOR_SHIMS, args.path)) {
          if (['zustand', 'zustand/middleware', 'clsx', 'tailwind-merge', 'classnames', 'immer', 'mitt', 'date-fns', 'marked', 'prismjs', 'lodash-es', 'lodash', 'lucide-react', 'react-router-dom', 'react-router'].includes(args.path)) {
            usedVendors.add('/vendor/spa-deps-bundle.js');
          } else if (args.path.startsWith('chart.js')) usedVendors.add('/vendor/chartjs-bundle.js');
          else if (args.path === 'd3') usedVendors.add('/vendor/d3-bundle.js');
          else if (args.path === 'leaflet') usedVendors.add('/vendor/leaflet-bundle.js');
          else if (args.path === 'three') usedVendors.add('/vendor/three-bundle.js');
          return { path: args.path, namespace: 'wdm-vendor' };
        }
        // Universal React icon package proxy (react-icons/fa, @heroicons/react/24/outline, etc.)
        if (/^(?:react-icons\/|@heroicons\/react|@tabler\/icons-react)/.test(args.path)) {
          usedVendors.add('/vendor/spa-deps-bundle.js');
          return { path: '__ICON_PROXY__', namespace: 'wdm-vendor' };
        }
        // Resolve SvelteKit / Vite `@/` or `$lib/` path aliases cleanly!
        if ((args.path.startsWith('@/') || args.path.startsWith('$lib/')) && repoDir) {
          const sub = args.path.startsWith('@/') ? args.path.slice(2) : args.path.slice(5);
          const bases = args.path.startsWith('$lib/')
            ? [path.join(repoDir, 'src', 'lib', sub), path.join(repoDir, 'lib', sub)]
            : [path.join(repoDir, 'src', sub), path.join(repoDir, sub)];
          for (const b of bases) {
            for (const ext of ['', '.ts', '.tsx', '.js', '.jsx', '.vue', '.svelte', '/index.ts', '/index.js']) {
              const cand = b + ext;
              if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
                return { path: cand };
              }
            }
          }
        }
        return null;
      });
      build.onLoad({ filter: /.*/, namespace: 'wdm-vendor' }, (args) => {
        if (args.path === '__ICON_PROXY__') {
          return { contents: 'module.exports = window.__WDM_DEPS__["react-icons"];', loader: 'js' };
        }
        return { contents: VENDOR_SHIMS[args.path], loader: 'js' };
      });
    },
  };

  const styleCollect = {
    name: 'wdm-style-collect',
    setup(build) {
      build.onLoad({ filter: /\.css$/i }, async (args) => {
        try {
          const css = fs.readFileSync(args.path, 'utf8');
          if (css.length <= 36000) collectedCss.push(css);
        } catch {}
        return { contents: 'export default {};', loader: 'js' };
      });
      build.onLoad({ filter: /\.s[ac]ss$/i }, async (args) => {
        try {
          const raw = fs.readFileSync(args.path, 'utf8');
          const css = compileSassText(raw, args.path);
          if (css && css.length <= 36000) collectedCss.push(css);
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
        if (errors && errors.length > 0) throw new Error(`Vue parse error: ${errors[0].message}`);
        for (const st of descriptor.styles || []) {
          if (!st.content || !st.content.trim()) continue;
          if (!st.lang || st.lang === 'css') collectedCss.push(st.content.trim());
          else if (st.lang === 'scss' || st.lang === 'sass') {
            const compiled = compileSassText(st.content, args.path);
            if (compiled) collectedCss.push(compiled);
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
          const tpl = compileVueTemplate({ source: descriptor.template.content, filename: args.path, id });
          renderCode = `${tpl.code}\n__sfc__.render = render;`;
        }
        return { contents: `${scriptCode}\n${renderCode}\nexport default __sfc__;\n`, loader, resolveDir: path.dirname(args.path) };
      });
    },
  };

  const sveltePlugin = {
    name: 'wdm-svelte-sfc',
    setup(build) {
      build.onLoad({ filter: /\.svelte$/i }, async (args) => {
        let src = fs.readFileSync(args.path, 'utf8');
        // Pre-compile <style lang="scss"> inside .svelte with Dart Sass!
        src = src.replace(/<style\b[^>]*lang\s*=\s*["']s[ac]ss["'][^>]*>([\s\S]*?)<\/style>/gi, (_m, body) => {
          const css = compileSassText(body, args.path);
          return `<style>${css}</style>`;
        });
        const compiled = compileSvelte(src, {
          filename: args.path,
          generate: 'client',
          css: 'external',
          dev: false,
          compatibility: { componentApi: 4 },
        });
        if (compiled.css && compiled.css.code) collectedCss.push(compiled.css.code);
        return { contents: compiled.js.code, loader: 'js', resolveDir: path.dirname(args.path) };
      });
    },
  };

  const solidPlugin = {
    name: 'wdm-solid-jsx',
    setup(build) {
      if (framework !== 'solid') return;
      build.onLoad({ filter: /\.[jt]sx$/i }, async (args) => {
        const src = fs.readFileSync(args.path, 'utf8');
        const isTs = args.path.endsWith('.tsx');
        const presets = [
          [path.join(ROOT, 'node_modules/babel-preset-solid'), {}],
        ];
        if (isTs) presets.push([path.join(ROOT, 'node_modules/@babel/preset-typescript'), {}]);
        const out = await babel.transformAsync(src, {
          filename: args.path,
          presets,
          babelrc: false,
          configFile: false,
        });
        return { contents: out?.code || '', loader: 'js', resolveDir: path.dirname(args.path) };
      });
    },
  };

  return [vendorShim, styleCollect, assetStub, vuePlugin, sveltePlugin, solidPlugin];
}

// ---------------------------------------------------------------------------
// Real Production Toolchains: Webpack 5, Babel ES5 + Terser, JS-Obfuscator
// ---------------------------------------------------------------------------

function runBabelEs5Terser(jsCode) {
  const bres = babel.transformSync(jsCode, {
    presets: [
      [path.join(ROOT, 'node_modules/@babel/preset-env'), {
        targets: { ie: '11' },
        modules: false,
        loose: false,
      }],
    ],
    babelrc: false,
    configFile: false,
    compact: false,
    sourceType: 'unambiguous',
  });
  const es5 = bres?.code || jsCode;
  return execFileSync('/usr/bin/terser', ['--compress', 'passes=2', '--mangle', '--toplevel'], {
    input: es5,
    encoding: 'utf8',
    timeout: 15000,
  }).trim();
}

function runJsObfuscator(jsCode, seedNum = 42) {
  const res = JavaScriptObfuscator.obfuscate(jsCode, {
    compact: true,
    controlFlowFlattening: false,
    deadCodeInjection: false,
    identifierNamesGenerator: 'hexadecimal',
    numbersToExpressions: true,
    renameGlobals: false,
    selfDefending: false,
    simplify: true,
    splitStrings: false,
    stringArray: true,
    stringArrayCallsTransform: true,
    stringArrayEncoding: ['none'],
    stringArrayIndexShift: true,
    stringArrayRotate: true,
    stringArrayShuffle: true,
    stringArrayThreshold: 0.75,
    transformObjectKeys: false,
    unicodeEscapeSequence: false,
    seed: seedNum,
  });
  return res.getObfuscatedCode();
}

async function runWebpack5Bundle(entryFileOrCode, isCode = true) {
  const td = fs.mkdtempSync(path.join(os.tmpdir(), 'wdm_wp5_'));
  try {
    let entryPath = entryFileOrCode;
    if (isCode) {
      // Split top-level helpers or wrap as a real multi-module Webpack 5 build so __webpack_modules__ & __webpack_require__ appear!
      const appMod = path.join(td, 'app.js');
      const bootMod = path.join(td, 'index.js');
      fs.writeFileSync(appMod, `export function __runApp() {\n${entryFileOrCode}\n}\n`, 'utf8');
      fs.writeFileSync(bootMod, `import { __runApp } from './app.js';\n__runApp();\n`, 'utf8');
      entryPath = bootMod;
    }
    const outFile = 'bundle.js';
    const compiler = webpack({
      mode: 'production',
      entry: entryPath,
      output: { path: td, filename: outFile },
      optimization: {
        minimize: true,
        concatenateModules: false, // preserve genuine __webpack_modules__ + __webpack_require__ structure!
      },
      performance: { hints: false },
      stats: 'errors-only',
    });
    await new Promise((resolve, reject) => {
      compiler.run((err, stats) => {
        compiler.close(() => {});
        if (err) return reject(err);
        if (stats && stats.hasErrors()) return reject(new Error(stats.toString('errors-only').slice(0, 300)));
        resolve();
      });
    });
    return fs.readFileSync(path.join(td, outFile), 'utf8').trim();
  } finally {
    try { fs.rmSync(td, { recursive: true, force: true }); } catch {}
  }
}

function makeSpaWrapperStdin(job) {
  const relEntry = './' + path.relative(job.resolve_dir, job.entry_path).replace(/\\/g, '/');
  if (job.mode === 'direct_entry') {
    return { contents: `import ${JSON.stringify(relEntry)};\n`, resolveDir: job.resolve_dir, loader: 'js' };
  }
  if (job.framework === 'react') {
    return {
      contents: `import React from 'react';
import { createRoot } from 'react-dom/client';
import * as AppMod from ${JSON.stringify(relEntry)};
const AppComponent = AppMod.default || AppMod.App || Object.values(AppMod).find((v) => typeof v === 'function');
if (AppComponent) {
  const rootEl = document.getElementById('root') || document.getElementById('app') || document.body.firstElementChild;
  createRoot(rootEl).render(React.createElement(AppComponent));
}\n`,
      resolveDir: job.resolve_dir,
      loader: 'js',
    };
  }
  if (job.framework === 'preact') {
    return {
      contents: `import { h, render } from 'preact';
import * as AppMod from ${JSON.stringify(relEntry)};
const AppComponent = AppMod.default || AppMod.App || Object.values(AppMod).find((v) => typeof v === 'function');
if (AppComponent) {
  const rootEl = document.getElementById('root') || document.getElementById('app') || document.body.firstElementChild;
  render(h(AppComponent, null), rootEl);
}\n`,
      resolveDir: job.resolve_dir,
      loader: 'js',
    };
  }
  if (job.framework === 'vue') {
    return {
      contents: `import { createApp } from 'vue';
import { createPinia } from 'pinia';
import AppComponent from ${JSON.stringify(relEntry)};
const rootEl = document.getElementById('app') || document.getElementById('root') || document.body.firstElementChild;
const app = createApp(AppComponent);
app.use(createPinia());
app.mount(rootEl);\n`,
      resolveDir: job.resolve_dir,
      loader: 'js',
    };
  }
  if (job.framework === 'svelte') {
    return {
      contents: `import AppComponent from ${JSON.stringify(relEntry)};
const rootEl = document.getElementById('app') || document.getElementById('root') || document.body.firstElementChild;
if (typeof AppComponent === 'function') {
  try {
    new AppComponent({ target: rootEl });
  } catch {
    import('svelte').then(({ mount }) => mount(AppComponent, { target: rootEl }));
  }
}\n`,
      resolveDir: job.resolve_dir,
      loader: 'js',
    };
  }
  if (job.framework === 'solid') {
    return {
      contents: `import { render } from 'solid-js/web';
import * as AppMod from ${JSON.stringify(relEntry)};
const AppComponent = AppMod.default || AppMod.App || Object.values(AppMod).find((v) => typeof v === 'function');
if (AppComponent) {
  const rootEl = document.getElementById('root') || document.getElementById('app') || document.body.firstElementChild;
  render(() => AppComponent({}), rootEl);
}\n`,
      resolveDir: job.resolve_dir,
      loader: 'js',
    };
  }
  return { contents: `import ${JSON.stringify(relEntry)};\n`, resolveDir: job.resolve_dir, loader: 'js' };
}

function frameworkVendorUrl(fw) {
  return {
    react: '/vendor/react-bundle.js',
    preact: '/vendor/preact-bundle.js',
    vue: '/vendor/vue-bundle.js',
    svelte: '/vendor/svelte-bundle.js',
    solid: '/vendor/solid-bundle.js',
    lit: '/vendor/lit-bundle.js',
    alpine: '/vendor/alpine-bundle.js',
    htmx: '/vendor/htmx-bundle.js',
  }[fw] || null;
}

async function bundleSpaJob(job) {
  const collectedCss = [];
  if (job.extra_css) collectedCss.push(job.extra_css);
  const usedVendors = new Set();
  const baseVendor = frameworkVendorUrl(job.framework);
  if (baseVendor) usedVendors.add(baseVendor);

  const stdin = makeSpaWrapperStdin(job);
  const commonOpts = {
    stdin,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    write: false,
    logLevel: 'silent',
    jsx: job.framework === 'solid' ? 'preserve' : 'transform',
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
      metafile: true,
      plugins: makeSpaPlugins(job.framework, collectedCss, usedVendors, job.repo_dir),
    });
    const cleanJs = cleanRes.outputFiles?.[0]?.text || '';
    const maxJs = job.max_js_chars || 44000;
    if (!cleanJs || cleanJs.length < 300 || cleanJs.length > maxJs) {
      return { id: job.id, ok: false, reason: `clean_js_len=${cleanJs.length}` };
    }
    const localInputs = Object.keys(cleanRes.metafile?.inputs || {}).filter((k) => !k.startsWith('wdm-vendor:') && !k.startsWith('<stdin>'));

    const toolchain = job.toolchain || 'esbuild_prod';
    let prodJs = '';
    if (toolchain === 'webpack5_prod') {
      prodJs = await runWebpack5Bundle(cleanJs, true);
    } else if (toolchain === 'babel_es5_terser') {
      prodJs = runBabelEs5Terser(cleanJs);
    } else if (toolchain === 'js_obfuscator') {
      const dummyCss = [];
      const minRes = await esbuild.build({
        ...commonOpts,
        minify: true,
        plugins: makeSpaPlugins(job.framework, dummyCss, new Set(), job.repo_dir),
      });
      const baseMin = minRes.outputFiles?.[0]?.text || cleanJs;
      prodJs = runJsObfuscator(baseMin, job.seed_num || 42);
    } else {
      const dummyCss = [];
      const minRes = await esbuild.build({
        ...commonOpts,
        minify: true,
        plugins: makeSpaPlugins(job.framework, dummyCss, new Set(), job.repo_dir),
      });
      prodJs = minRes.outputFiles?.[0]?.text || '';
    }

    if (!prodJs || prodJs.length < 150 || prodJs.length > maxJs * 1.4) {
      return { id: job.id, ok: false, reason: `prod_js_len=${prodJs.length}` };
    }

    const uniqueCss = [...new Set(collectedCss.map((c) => c.trim()).filter(Boolean))].join('\n\n');
    if (uniqueCss.length > 34000) {
      return { id: job.id, ok: false, reason: `css_len=${uniqueCss.length}` };
    }

    const title = (job.title || 'Web Application').replace(/[<>]/g, '');
    const vendorScripts = [...usedVendors].map((u) => `  <script src="${u}"></script>`).join('\n');
    const styleBlock = uniqueCss ? `\n  <style>\n${uniqueCss}\n  </style>` : '';
    const vendorBlock = vendorScripts ? `\n${vendorScripts}` : '';
    const bodyHtml = job.body_html || '<div id="root"></div><div id="app"></div>';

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
  <script>${prodJs.trim()}</script>
</body>
</html>`;

    return {
      id: job.id,
      ok: true,
      toolchain,
      local_file_count: localInputs.length,
      vendor_deps: [...usedVendors],
      orig_html: origHtml,
      min_base_html: minBaseHtml,
      clean_js_chars: cleanJs.length,
      prod_js_chars: prodJs.length,
      css_chars: uniqueCss.length,
    };
  } catch (err) {
    return { id: job.id, ok: false, reason: String(err.message || err).slice(0, 220) };
  }
}

async function transformHtmlJob(job) {
  const html = String(job.html || '');
  const toolchain = job.toolchain || 'webpack5_prod';
  const scriptRe = /(<script\b([^>]*)>)([\s\S]*?)(<\/script>)/gi;
  try {
    let transformed = '';
    let lastIdx = 0;
    let didTransformJs = false;
    for (const m of html.matchAll(scriptRe)) {
      transformed += html.slice(lastIdx, m.index);
      lastIdx = m.index + m[0].length;
      const [full, openTag, attrs, body, closeTag] = m;
      const isExternal = /\bsrc\s*=/i.test(attrs);
      const isNonJs = /type\s*=\s*["']?(?!text\/javascript|application\/javascript|module)([^"'\s>]+)/i.test(attrs);
      if (isExternal || isNonJs || !body.trim()) {
        transformed += full;
        continue;
      }
      let outJs = body;
      if (toolchain === 'webpack5_prod') {
        outJs = await runWebpack5Bundle(body, true);
      } else if (toolchain === 'babel_es5_terser') {
        outJs = runBabelEs5Terser(body);
      } else if (toolchain === 'js_obfuscator') {
        outJs = runJsObfuscator(body, job.seed_num || 42);
      } else {
        outJs = execFileSync('/usr/bin/terser', ['--compress', 'passes=2', '--mangle'], {
          input: body, encoding: 'utf8', timeout: 15000,
        }).trim();
      }
      didTransformJs = true;
      transformed += `${openTag}${outJs}${closeTag}`;
    }
    transformed += html.slice(lastIdx);

    const minHtml = await htmlMinify(transformed, {
      collapseWhitespace: true,
      conservativeCollapse: false,
      removeComments: true,
      minifyCSS: true,
      minifyJS: false,
      removeAttributeQuotes: Boolean(job.strip_quotes),
      removeRedundantAttributes: true,
      collapseBooleanAttributes: true,
    });
    return { id: job.id, ok: true, toolchain, did_js: didTransformJs, min_html: minHtml };
  } catch (err) {
    return { id: job.id, ok: false, reason: String(err.message || err).slice(0, 220) };
  }
}

async function main() {
  const args = process.argv.slice(2);
  let mode = 'spa-batch';
  let inputPath = null;
  let outputPath = null;
  let concurrency = 4;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--mode') mode = args[++i];
    else if (args[i] === '--input') inputPath = args[++i];
    else if (args[i] === '--output') outputPath = args[++i];
    else if (args[i] === '--concurrency') concurrency = Math.max(1, parseInt(args[++i], 10) || 4);
  }
  const jobs = fs.readFileSync(inputPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const out = fs.createWriteStream(outputPath, { flags: 'w', encoding: 'utf8' });
  let idx = 0;
  const workerFn = mode === 'html-transform' ? transformHtmlJob : bundleSpaJob;
  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (idx < jobs.length) {
      const cur = jobs[idx++];
      const res = await workerFn(cur);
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
