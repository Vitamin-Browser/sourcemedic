/**
 * Unified registry of all 8 Wave 8 genuinely distinct modern-framework
 * browser webapp architecture generators.
 */
import {
  genJsxVdomHooks,
  genReactiveSignalsProxy,
  genWebComponentsElements,
  genTsEnumPrivateEngine,
} from './w8_arch_generators_a.mjs';
import {
  genCanvasSimWorkbench,
  genSvgTopologyEditor,
  genFormRuleWizard,
  genSplitPaneExplorer,
} from './w8_arch_generators_b.mjs';

export const W8_ARCH_GENERATORS = {
  jsx_vdom_hooks: genJsxVdomHooks,
  reactive_signals_proxy: genReactiveSignalsProxy,
  web_components_elements: genWebComponentsElements,
  ts_enum_private_engine: genTsEnumPrivateEngine,
  canvas_sim_workbench: genCanvasSimWorkbench,
  svg_topology_editor: genSvgTopologyEditor,
  form_rule_wizard: genFormRuleWizard,
  split_pane_explorer: genSplitPaneExplorer,
};
