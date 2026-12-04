import {readSearchSyntax, writeSearchSyntax} from "../features/search-syntax.js";
// Recovered initializer; surrounding module bindings are supplied at build time.
export default () => {
  let _c = (0, Z.c)(90);
  let translate = a();
  let router = ot();
  let navigate = Ft();
  let i = Ce();
  let {
    data: o
  } = Sn(i?.name);
  let s = o === void 0 ? [] : o;
  let {
    filters: filters,
    setFilters: setFilters,
    setMemoView: setMemoView,
    memoView: d
  } = UV();
  let {
    duplicateSpaceTitles: f,
    selectedSpace: selectedSpace,
    selectedSpaceName: selectedSpaceName
  } = JU();
  let {
    quickFindOpen: quickFindOpen,
    setQuickFindOpen: setQuickFindOpen
  } = IZ();
  let [query, setQuery] = (0, Q.useState)(``);
  let [mode, setMode] = (0, Q.useState)(readSearchSyntax);
  let [x, S] = (0, Q.useState)(true);
  let [C, w] = (0, Q.useState)(false);
  let {
    profile: T
  } = FI();
  let E = (0, Q.useId)();
  let D = (0, Q.useId)();
  let O = (0, Q.useId)();
  let viewTitle = (OH(router.pathname) ? s.find(e => CH(e.name) === d) : void 0)?.title || y1(router.pathname, translate);
  let A;
  if (_c[0] === selectedSpaceName) {
    A = _c[1];
  } else {
    A = selectedSpaceName ? Ct(selectedSpaceName) : ``;
    _c[0] = selectedSpaceName;
    _c[1] = A;
  }
  let j = A;
  let M;
  if (_c[2] === selectedSpaceName) {
    M = _c[3];
  } else {
    M = selectedSpaceName ? Xe(selectedSpaceName) : ``;
    _c[2] = selectedSpaceName;
    _c[3] = M;
  }
  let N = M;
  let P = selectedSpace ? f.has(selectedSpace.title) : !!selectedSpaceName;
  let F;
  if (_c[4] !== selectedSpace?.title || _c[5] !== translate) {
    F = selectedSpace?.title || translate(`space.current`);
    _c[4] = selectedSpace?.title;
    _c[5] = translate;
    _c[6] = F;
  } else {
    F = _c[6];
  }
  let I = `${F}${P && j ? ` (${j})` : ``}`;
  let L;
  if (_c[7] !== selectedSpace?.title || _c[8] !== translate) {
    L = selectedSpace?.title || translate(`space.current`);
    _c[7] = selectedSpace?.title;
    _c[8] = translate;
    _c[9] = L;
  } else {
    L = _c[9];
  }
  let R = `${L}${P && N ? ` (${N})` : ``}`;
  let scopeLabel = selectedSpaceName ? `${I} · ${viewTitle}` : viewTitle;
  let B = selectedSpaceName ? `${R} · ${viewTitle}` : viewTitle;
  let V;
  let H;
  if (_c[10] !== filters || _c[11] !== quickFindOpen) {
    V = () => {
      if (!quickFindOpen) return;
      S(true);
      w(false);
      let e = _1(filters);
      setMode(e.query.trim() ? e.mode : readSearchSyntax());
      setQuery(e.query);
    };
    H = [filters, quickFindOpen];
    _c[10] = filters;
    _c[11] = quickFindOpen;
    _c[12] = V;
    _c[13] = H;
  } else {
    V = _c[12];
    H = _c[13];
  }
  (0, Q.useEffect)(V, H);
  let U = query.trim();
  let semanticSearchAvailable = !!(i && T.aiFeatures?.semanticSearch && mode === `text`);
  let semanticSearch = semanticSearchAvailable && !!U;
  let K = semanticSearch && C;
  let q;
  if (_c[14] !== filters || _c[15] !== router.pathname || _c[16] !== router.search || _c[17] !== mode || _c[18] !== navigate || _c[19] !== query || _c[20] !== setFilters || _c[21] !== setMemoView || _c[22] !== setQuickFindOpen) {
    q = e => {
      let t = e === void 0 ? `words` : e;
      let i = v1(router.pathname, query, filters, mode, router.search, t);
      if (i.destination) {
        setMemoView(void 0);
        navigate(i.destination);
      } else {
        setFilters(i.filters);
      }
      setQuickFindOpen(false);
    };
    _c[14] = filters;
    _c[15] = router.pathname;
    _c[16] = router.search;
    _c[17] = mode;
    _c[18] = navigate;
    _c[19] = query;
    _c[20] = setFilters;
    _c[21] = setMemoView;
    _c[22] = setQuickFindOpen;
    _c[23] = q;
  } else {
    q = _c[23];
  }
  let J = q;
  let Y;
  if (_c[24] !== K || _c[25] !== J) {
    Y = e => {
      e.preventDefault();
      J(K ? `about` : `words`);
    };
    _c[24] = K;
    _c[25] = J;
    _c[26] = Y;
  } else {
    Y = _c[26];
  }
  let X = Y;
  let ee;
  if (_c[27] !== K || _c[28] !== semanticSearch || _c[29] !== mode || _c[30] !== J) {
    ee = event => {
      if (semanticSearch && (event.key === `ArrowDown` || event.key === `ArrowUp`)) {
        event.preventDefault();
        w(event.key === `ArrowDown`);
      } else {
        event.key !== `Enter` || mode === `cel` && event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229 || (event.preventDefault(), J(K ? `about` : `words`));
      }
    };
    _c[27] = K;
    _c[28] = semanticSearch;
    _c[29] = mode;
    _c[30] = J;
    _c[31] = ee;
  } else {
    ee = _c[31];
  }
  let te = ee;
  let ne;
  if (_c[32] === Symbol.for(`react.memo_cache_sentinel`)) {
    ne = e => {
      setQuery(e.target.value);
      w(false);
    };
    _c[32] = ne;
  } else {
    ne = _c[32];
  }
  let re;
  if (_c[33] !== x || _c[34] !== te || _c[35] !== query) {
    re = {
      autoFocus: x,
      value: query,
      onChange: ne,
      onKeyDown: te
    };
    _c[33] = x;
    _c[34] = te;
    _c[35] = query;
    _c[36] = re;
  } else {
    re = _c[36];
  }
  let inputProps = re;
  let ae = vm;
  let oe = vm;
  let searchLabel;
  if (_c[37] === translate) {
    searchLabel = _c[38];
  } else {
    searchLabel = translate(`common.search`);
    _c[37] = translate;
    _c[38] = searchLabel;
  }
  let ce;
  if (_c[39] === searchLabel) {
    ce = _c[40];
  } else {
    ce = (0, $.jsx)(Cm, {
      className: `mu-visually-hidden`,
      children: searchLabel
    });
    _c[39] = searchLabel;
    _c[40] = ce;
  }
  let le = translate(`search.search-scope`, {
    scope: scopeLabel
  });
  let ue;
  if (_c[41] === le) {
    ue = _c[42];
  } else {
    ue = (0, $.jsx)(wm, {
      className: `mu-visually-hidden`,
      children: le
    });
    _c[41] = le;
    _c[42] = ue;
  }
  let de;
  if (_c[43] !== B || _c[44] !== scopeLabel) {
    de = (0, $.jsx)(`span`, {
      className: `min-w-0 truncate mu-caption text-mu-text-secondary`,
      title: scopeLabel,
      children: B
    });
    _c[43] = B;
    _c[44] = scopeLabel;
    _c[45] = de;
  } else {
    de = _c[45];
  }
  let modeLabel;
  if (_c[46] === translate) {
    modeLabel = _c[47];
  } else {
    modeLabel = translate(`search.mode`);
    _c[46] = translate;
    _c[47] = modeLabel;
  }
  let modeValue;
  if (_c[48] === mode) {
    modeValue = _c[49];
  } else {
    modeValue = [mode];
    _c[48] = mode;
    _c[49] = modeValue;
  }
  let me;
  let he;
  let ge;
  let _e;
  if (_c[50] === Symbol.for(`react.memo_cache_sentinel`)) {
    me = e => {
      let [t] = e;
      if (t) { writeSearchSyntax(t); setMode(t); }
    };
    he = () => S(false);
    ge = () => S(true);
    _e = [`text`, `cel`];
    _c[50] = me;
    _c[51] = he;
    _c[52] = ge;
    _c[53] = _e;
  } else {
    me = _c[50];
    he = _c[51];
    ge = _c[52];
    _e = _c[53];
  }
  let modeOptions;
  if (_c[54] === translate) {
    modeOptions = _c[55];
  } else {
    modeOptions = _e.map(e => (0, $.jsx)(eS, {
      value: e,
      children: translate(e === `cel` ? `search.expression-mode` : `search.text`)
    }, e));
    _c[54] = translate;
    _c[55] = modeOptions;
  }
  let modeSwitcher;
  if (_c[56] !== modeLabel || _c[57] !== modeValue || _c[58] !== modeOptions) {
    modeSwitcher = (0, $.jsx)(iS, {
      size: `sm`,
      className: `shrink-0`,
      "aria-label": modeLabel,
      value: modeValue,
      onValueChange: me,
      onKeyDownCapture: he,
      onClickCapture: ge,
      children: modeOptions
    });
    _c[56] = modeLabel;
    _c[57] = modeValue;
    _c[58] = modeOptions;
    _c[59] = modeSwitcher;
  } else {
    modeSwitcher = _c[59];
  }
  let header;
  if (_c[60] !== de || _c[61] !== modeSwitcher) {
    header = (0, $.jsxs)(`div`, {
      className: `flex items-center justify-between gap-3 border-b border-mu-line/50 px-4 py-2`,
      children: [de, modeSwitcher]
    });
    _c[60] = de;
    _c[61] = modeSwitcher;
    _c[62] = header;
  } else {
    header = _c[62];
  }
  let body;
  if (_c[63] !== K || _c[64] !== D || _c[65] !== O || _c[66] !== semanticSearch || _c[67] !== B || _c[68] !== inputProps || _c[69] !== E || _c[70] !== mode || _c[71] !== semanticSearchAvailable || _c[72] !== scopeLabel || _c[73] !== translate) {
    body = mode === `cel` ? (0, $.jsxs)(`div`, {
      className: `space-y-3 p-4`,
      children: [(0, $.jsx)(rx, {
        ...inputProps,
        rows: 3,
        className: `field-sizing-fixed max-h-[40dvh] resize-y font-mono`,
        placeholder: `"work" in tags && !content.contains("GitHub")`,
        "aria-label": translate(`search.expression`),
        "aria-describedby": E
      }), (0, $.jsxs)(`div`, {
        className: `flex items-end justify-between gap-3`,
        children: [(0, $.jsxs)(`div`, {
          className: `min-w-0 space-y-1 mu-caption text-mu-text-secondary`,
          children: [(0, $.jsx)(`p`, {
            id: E,
            children: translate(`search.keyboard-hint`)
          }), (0, $.jsx)(`a`, {
            href: `https://usememos.com/docs/usage/shortcuts#filter-expression-syntax`,
            target: `_blank`,
            rel: `noopener noreferrer`,
            className: `inline-block underline underline-offset-2 hover:text-mu-text`,
            children: translate(`search.syntax-help`)
          })]
        }), (0, $.jsx)(ia, {
          variant: `primary`,
          type: `submit`,
          size: `sm`,
          className: `shrink-0`,
          children: translate(`common.search`)
        })]
      })]
    }) : (0, $.jsx)(`div`, {
      className: semanticSearch ? `px-4 pt-3 pb-2` : `px-4 py-3`,
      children: (0, $.jsx)(Kg, {
        ...inputProps,
        ...(semanticSearchAvailable && {
          role: `combobox`,
          "aria-expanded": semanticSearch,
          "aria-controls": semanticSearch ? D : void 0,
          "aria-activedescendant": K ? O : void 0,
          "aria-autocomplete": `none`
        }),
        prefix: (0, $.jsx)(Oo, {}),
        placeholder: translate(`search.search-scope`, {
          scope: B
        }),
        "aria-label": translate(`search.search-scope`, {
          scope: scopeLabel
        }),
        suffix: (0, $.jsxs)(sa, {
          children: [(0, $.jsx)(ea, {
            render: (0, $.jsx)(ia, {
              type: `submit`,
              variant: `ghost`,
              size: `sm`,
              "aria-label": translate(`common.search`),
              icon: (0, $.jsx)(ed, {})
            })
          }), (0, $.jsx)(oi, {
            children: translate(`common.search`)
          })]
        })
      })
    });
    _c[63] = K;
    _c[64] = D;
    _c[65] = O;
    _c[66] = semanticSearch;
    _c[67] = B;
    _c[68] = inputProps;
    _c[69] = E;
    _c[70] = mode;
    _c[71] = semanticSearchAvailable;
    _c[72] = scopeLabel;
    _c[73] = translate;
    _c[74] = body;
  } else {
    body = _c[74];
  }
  let Se = semanticSearch && (0, $.jsx)(`div`, {
    id: D,
    role: `listbox`,
    "aria-label": translate(`search.ai-search`),
    className: `flex flex-col px-2 pb-2`,
    children: (0, $.jsxs)(`div`, {
      id: O,
      role: `option`,
      "aria-selected": K,
      "data-highlighted": K ? `` : void 0,
      className: `mu-menu-item mu-s-md cursor-default gap-2 pointer-coarse:min-h-11`,
      onPointerMove: () => w(true),
      onPointerLeave: () => w(false),
      onMouseDown: x1,
      onClick: () => J(`about`),
      children: [(0, $.jsx)(`span`, {
        className: `min-w-0 truncate mu-body text-mu-text`,
        children: translate(`search.find-about`, {
          query: U
        })
      }), (0, $.jsx)(`span`, {
        className: `flex shrink-0`,
        children: (0, $.jsx)(Is, {
          tone: `outline`,
          children: translate(`search.ai-label`)
        })
      })]
    })
  });
  let form;
  if (_c[75] !== X || _c[76] !== header || _c[77] !== body || _c[78] !== Se) {
    form = (0, $.jsxs)(`form`, {
      onSubmit: X,
      children: [header, body, Se]
    });
    _c[75] = X;
    _c[76] = header;
    _c[77] = body;
    _c[78] = Se;
    _c[79] = form;
  } else {
    form = _c[79];
  }
  let popup;
  if (_c[80] !== oe.Popup || _c[81] !== ce || _c[82] !== ue || _c[83] !== form) {
    popup = (0, $.jsxs)(oe.Popup, {
      variant: `bare`,
      sheet: false,
      className: `w-lg self-start mt-[max(0px,calc(12vh-var(--mu-space-6)))] sm:mt-[max(0px,calc(16vh-var(--mu-space-6)))]`,
      children: [ce, ue, form]
    });
    _c[80] = oe.Popup;
    _c[81] = ce;
    _c[82] = ue;
    _c[83] = form;
    _c[84] = popup;
  } else {
    popup = _c[84];
  }
  let Ee;
  if (_c[85] !== quickFindOpen || _c[86] !== setQuickFindOpen || _c[87] !== ae.Root || _c[88] !== popup) {
    Ee = (0, $.jsx)(ae.Root, {
      open: quickFindOpen,
      onOpenChange: setQuickFindOpen,
      children: popup
    });
    _c[85] = quickFindOpen;
    _c[86] = setQuickFindOpen;
    _c[87] = ae.Root;
    _c[88] = popup;
    _c[89] = Ee;
  } else {
    Ee = _c[89];
  }
  return Ee;
};
