#!/usr/bin/env node
/**
 * Build local browser vendor bundles in /home/werg/web-deminify/vendor/
 * for ALL frontend frameworks (React, Preact, Vue 3, Svelte 5, SolidJS, Alpine, Lit, HTMX),
 * SPA ecosystem libraries (Zustand, Pinia, clsx, tailwind-merge, classnames, immer, mitt,
 * date-fns, marked, prismjs, lodash-es, lucide-react, memory react-router-dom, icon proxies),
 * and heavy interactive libraries (Chart.js, D3, Leaflet, Three.js, Sortable, Flatpickr, KaTeX).
 */

import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const VENDOR_DIR = path.join(ROOT, 'vendor');
fs.mkdirSync(VENDOR_DIR, { recursive: true });

const entries = [
  {
    name: 'react-bundle.js',
    code: `
      import * as React from 'react';
      import * as ReactDOM from 'react-dom';
      import * as ReactDOMClient from 'react-dom/client';
      import * as JSXRuntime from 'react/jsx-runtime';
      window.React = React.default || React;
      window.ReactDOM = Object.assign({}, ReactDOM, ReactDOMClient);
      window.__WDM_REACT__ = {
        React: Object.assign({}, React, { default: React.default || React }),
        ReactDOM: Object.assign({}, ReactDOM, ReactDOMClient, { default: Object.assign({}, ReactDOM, ReactDOMClient) }),
        ReactDOMClient: Object.assign({}, ReactDOMClient, { default: ReactDOMClient }),
        JSXRuntime: Object.assign({}, JSXRuntime, { default: JSXRuntime }),
      };
    `,
  },
  {
    name: 'preact-bundle.js',
    code: `
      import * as preact from 'preact';
      import * as hooks from 'preact/hooks';
      import * as compat from 'preact/compat';
      import * as jsxRuntime from 'preact/jsx-runtime';
      window.preact = preact;
      window.preactHooks = hooks;
      window.__WDM_PREACT__ = { preact, hooks, compat, jsxRuntime };
    `,
  },
  {
    name: 'vue-bundle.js',
    code: `
      import * as Vue from 'vue/dist/vue.esm-bundler.js';
      import * as Pinia from 'pinia';
      import * as VueRouter from 'vue-router';
      window.Vue = Vue;
      window.__WDM_VUE__ = Vue;
      window.__WDM_PINIA__ = Pinia;
      window.__WDM_VUE_ROUTER__ = VueRouter;
    `,
  },
  {
    name: 'svelte-bundle.js',
    code: `
      import 'svelte/internal/init-operations';
      import 'svelte/internal/disclose-version';
      import 'svelte/internal/flags/legacy';
      import * as svelte from 'svelte';
      import * as svelteInternalClient from 'svelte/internal/client';
      import * as svelteLegacy from 'svelte/legacy';
      import * as svelteStore from 'svelte/store';
      import * as svelteTransition from 'svelte/transition';
      import * as svelteMotion from 'svelte/motion';
      import * as svelteEasing from 'svelte/easing';
      window.__WDM_SVELTE__ = {
        svelte,
        client: svelteInternalClient,
        legacy: svelteLegacy,
        store: svelteStore,
        transition: svelteTransition,
        motion: svelteMotion,
        easing: svelteEasing,
      };
    `,
  },
  {
    name: 'solid-bundle.js',
    code: `
      import * as solid from 'solid-js/dist/solid.js';
      import * as solidWeb from 'solid-js/web/dist/web.js';
      import * as solidStore from 'solid-js/store/dist/store.js';
      window.__WDM_SOLID__ = { solid, web: solidWeb, store: solidStore };
    `,
  },
  {
    name: 'alpine-bundle.js',
    code: `
      import Alpine from 'alpinejs';
      window.Alpine = Alpine;
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => Alpine.start());
      } else {
        Alpine.start();
      }
    `,
  },
  {
    name: 'lit-bundle.js',
    code: `
      import * as lit from 'lit';
      import * as classMap from 'lit/directives/class-map.js';
      import * as styleMap from 'lit/directives/style-map.js';
      import * as repeat from 'lit/directives/repeat.js';
      window.__WDM_LIT__ = { lit, classMap, styleMap, repeat };
    `,
  },
  {
    name: 'htmx-bundle.js',
    code: `
      import htmx from 'htmx.org';
      window.htmx = htmx;
    `,
  },
  {
    name: 'spa-deps-bundle.js',
    code: `
      import * as zustand from 'zustand';
      import * as zustandMiddleware from 'zustand/middleware';
      import clsx, { clsx as clsxNamed } from 'clsx';
      import * as tailwindMerge from 'tailwind-merge';
      import classnames from 'classnames';
      import * as immer from 'immer';
      import mitt from 'mitt';
      import * as dateFns from 'date-fns';
      import * as marked from 'marked';
      import Prism from 'prismjs';
      import * as lodashEs from 'lodash-es';
      import * as lucideReact from 'lucide-react';
      import * as reduxToolkit from '@reduxjs/toolkit';
      import * as reactRedux from 'react-redux';
      import * as zod from 'zod';
      import * as tanstackTable from '@tanstack/react-table';

      // Pass-through framer-motion shim (renders clean native elements with full layout & children)
      const makeMotionProxy = () => {
        const motion = new Proxy({}, {
          get(_t, tag) {
            if (tag === '__esModule') return true;
            return function MotionEl(props = {}) {
              const R = window.React;
              if (!R) return null;
              const { initial, animate, exit, transition, variants, whileHover, whileTap, layout, ...rest } = props;
              return R.createElement(String(tag), rest, props.children);
            };
          }
        });
        return {
          motion,
          AnimatePresence: ({ children }) => children || null,
          useAnimation: () => ({ start: () => Promise.resolve(), stop: () => {} }),
          useMotionValue: (v) => ({ get: () => v, set: () => {} }),
          useTransform: () => ({ get: () => 0 }),
          useScroll: () => ({ scrollY: { get: () => 0 }, scrollYProgress: { get: () => 0 } }),
        };
      };

      // Universal deterministic SVG icon proxy for react-icons/*, @heroicons/*, etc.
      const makeReactIcon = (name) => function Icon(props = {}) {
        const R = window.React;
        if (!R) return null;
        const size = props.size || 18;
        return R.createElement('svg', {
          width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
          stroke: props.color || 'currentColor', strokeWidth: 2,
          className: props.className, 'data-icon': String(name),
        }, R.createElement('circle', { cx: 12, cy: 12, r: 8 }));
      };
      const iconProxy = new Proxy({}, {
        get(_t, prop) {
          if (prop === '__esModule') return true;
          if (prop === 'default') return iconProxy;
          return makeReactIcon(prop);
        }
      });

      // Lightweight browser-safe memory router shim for react-router-dom SPAs
      const makeRouterShim = () => {
        const getR = () => window.React;
        const Ctx = () => getR()?.createContext?.({ path: '/', setPath: () => {} });
        let RouterCtx = null;
        const ensureCtx = () => { if (!RouterCtx) RouterCtx = Ctx(); return RouterCtx; };
        const Router = ({ children }) => {
          const R = getR();
          const [p, setP] = R.useState('/');
          return R.createElement(ensureCtx().Provider, { value: { path: p, setPath: setP } }, children);
        };
        const Routes = ({ children }) => {
          const R = getR();
          const { path } = R.useContext(ensureCtx());
          const arr = R.Children.toArray(children);
          for (const ch of arr) {
            const rp = ch?.props?.path;
            if (rp === path || rp === '/' || rp === '*' || rp === undefined) {
              return ch?.props?.element || ch?.props?.children || null;
            }
          }
          return arr[0]?.props?.element || arr[0]?.props?.children || null;
        };
        const Route = ({ element, children }) => element || children || null;
        const Link = ({ to, children, onClick, ...rest }) => {
          const R = getR();
          const { setPath } = R.useContext(ensureCtx());
          return R.createElement('a', {
            href: typeof to === 'string' ? '#' + to : '#/',
            onClick: (e) => { e.preventDefault(); if (typeof to === 'string') setPath(to); onClick?.(e); },
            ...rest,
          }, children);
        };
        return {
          BrowserRouter: Router, HashRouter: Router, MemoryRouter: Router, Router,
          Routes, Switch: Routes, Route, Link, NavLink: Link,
          Outlet: () => null, Navigate: () => null,
          useNavigate: () => { const R = getR(); const { setPath } = R.useContext(ensureCtx()); return (to) => { if (typeof to === 'string') setPath(to); }; },
          useLocation: () => { const R = getR(); const { path } = R.useContext(ensureCtx()); return { pathname: path, search: '', hash: '', state: null }; },
          useParams: () => ({}),
          useSearchParams: () => [new URLSearchParams(), () => {}],
        };
      };

      window.__WDM_DEPS__ = {
        zustand: Object.assign({}, zustand, { default: zustand.create }),
        'zustand/middleware': zustandMiddleware,
        clsx: Object.assign(clsx, { default: clsx, clsx: clsxNamed }),
        'tailwind-merge': tailwindMerge,
        classnames: Object.assign(classnames, { default: classnames }),
        immer: Object.assign({}, immer, { default: immer.produce }),
        mitt: Object.assign(mitt, { default: mitt }),
        'date-fns': dateFns,
        marked: Object.assign({}, marked, { default: marked.marked }),
        prismjs: Object.assign({}, Prism, { default: Prism }),
        'lodash-es': Object.assign({}, lodashEs, { default: lodashEs }),
        lodash: Object.assign({}, lodashEs, { default: lodashEs }),
        'lucide-react': lucideReact,
        'react-icons': iconProxy,
        'react-router-dom': makeRouterShim(),
        '@reduxjs/toolkit': reduxToolkit,
        'react-redux': reactRedux,
        zod: Object.assign({}, zod, { default: zod.z }),
        '@tanstack/react-table': tanstackTable,
        'framer-motion': makeMotionProxy(),
      };
    `,
  },
  {
    name: 'apexcharts-bundle.js',
    code: `import ApexCharts from 'apexcharts'; window.ApexCharts = ApexCharts; window.__WDM_APEXCHARTS__ = Object.assign(ApexCharts, { default: ApexCharts });`,
  },
  {
    name: 'mermaid-bundle.js',
    code: `import mermaid from 'mermaid'; mermaid.initialize({ startOnLoad: true }); window.mermaid = mermaid; window.__WDM_MERMAID__ = mermaid;`,
  },
  {
    name: 'codemirror-bundle.js',
    code: `import CodeMirror from 'codemirror'; import 'codemirror/mode/javascript/javascript.js'; import 'codemirror/mode/xml/xml.js'; import 'codemirror/mode/css/css.js'; window.CodeMirror = CodeMirror; window.__WDM_CODEMIRROR__ = CodeMirror;`,
  },
  {
    name: 'fullcalendar-bundle.js',
    code: `import * as FCCore from '@fullcalendar/core'; import dayGridPlugin from '@fullcalendar/daygrid'; window.FullCalendar = Object.assign({}, FCCore, { dayGridPlugin }); window.__WDM_FULLCALENDAR__ = { core: FCCore, dayGrid: dayGridPlugin };`,
  },
  {
    name: 'chartjs-bundle.js',
    code: `import Chart from 'chart.js/auto'; window.Chart = Chart; window.__WDM_CHARTJS__ = Object.assign({ Chart, default: Chart }, Chart);`,
  },
  {
    name: 'd3-bundle.js',
    code: `import * as d3 from 'd3'; window.d3 = d3; window.__WDM_D3__ = d3;`,
  },
  {
    name: 'leaflet-bundle.js',
    code: `import * as L from 'leaflet'; window.L = L.default || L; window.__WDM_LEAFLET__ = L;`,
  },
  {
    name: 'three-bundle.js',
    code: `import * as THREE from 'three'; window.THREE = THREE; window.__WDM_THREE__ = THREE;`,
  },
  {
    name: 'sortable-bundle.js',
    code: `import Sortable from 'sortablejs'; window.Sortable = Sortable;`,
  },
  {
    name: 'flatpickr-bundle.js',
    code: `import flatpickr from 'flatpickr'; window.flatpickr = flatpickr;`,
  },
  {
    name: 'katex-bundle.js',
    code: `import katex from 'katex'; window.katex = katex;`,
  },
];

const stubDevtools = {
  name: 'stub-devtools',
  setup(build) {
    build.onResolve({ filter: /^@vue\/devtools-api$/ }, () => ({ path: 'devtools', namespace: 'stub' }));
    build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export function setupDevtoolsPlugin() {}', loader: 'js' }));
  },
};

for (const item of entries) {
  await esbuild.build({
    stdin: { contents: item.code, resolveDir: ROOT, loader: 'js' },
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [stubDevtools],
    outfile: path.join(VENDOR_DIR, item.name),
  });
  const sz = fs.statSync(path.join(VENDOR_DIR, item.name)).size;
  console.log(`Built vendor/${item.name} (${(sz / 1024).toFixed(1)} KB)`);
}
