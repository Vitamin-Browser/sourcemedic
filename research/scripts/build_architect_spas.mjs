#!/usr/bin/env node
/**
 * Build 24 rich, multi-subsystem Web Apps / SPAs (18 train + 6 held-out eval) with 20-64 source files
 * each, bundled via esbuild (both minified IIFE mega-bundles and split ESM chunks) with private
 * Source Map v3 + HTML DOM outlines for `sourcemedic.architect.v1` SFT, RL, and Eval.
 *
 * Output: `.local/sourcemedic-architect-spas/{train,eval}/<app_slug>/`
 *   - `meta.json` (domain, split, pageUrl, html, bundles: [{ file, map, format, siblingBundles }])
 *   - `dist/*.js` + `dist/*.js.map`
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from '../../service/node_modules/esbuild/lib/main.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const OUT_ROOT = path.join(REPO_ROOT, '.local', 'sourcemedic-architect-spas');

/**
 * Each app spec defines a distinct real-world web product, its URL, and its genuine 2-3 level
 * subsystem tree. Apps with `mega: true` generate 52-62 source files to exercise 2-level
 * hierarchical Architect (`SUBSYSTEM_ARCHITECT_SYSTEM_PROMPT` for > 48 modules).
 */
const APP_SPECS = [
  // ===================== TRAIN (18 apps; 6 mega) =====================
  {
    slug: 'streamcraft-studio',
    split: 'train',
    mega: true,
    pageUrl: 'https://studio.streamcraft.example/watch/sc-9012',
    title: 'StreamCraft Video Studio',
    prefix: 'sc',
    subsystems: {
      player: ['playback-controls', 'caption-tracks', 'quality-selector', 'timeline-scrubber', 'buffer-health', 'miniplayer-dock', 'hotkey-handler', 'volume-mixer', 'chapter-markers'],
      feed: ['home-grid', 'shorts-shelf', 'watch-next-rail', 'channel-banner', 'recommendation-ranker', 'thumbnail-preview', 'playlist-drawer', 'live-badge'],
      comments: ['comment-thread', 'reply-composer', 'reaction-picker', 'moderation-filter', 'pinned-highlight', 'mention-autocomplete'],
      api: ['innertube-client', 'browse-endpoint', 'playback-heartbeat', 'transcript-fetcher', 'analytics-beacon', 'auth-refresh', 'upload-chunker'],
      state: ['watch-history', 'playback-prefs', 'queue-store', 'subscription-cache', 'offline-downloads', 'session-sync'],
      studio: ['trim-editor', 'audio-waveform', 'subtitle-aligner', 'end-screen-layout', 'monetization-rules', 'copyright-claims'],
      components: ['modal-dialog', 'toast-banner', 'dropdown-menu', 'search-omnibox', 'avatar-chip', 'skeleton-loader'],
      lib: ['timecode-format', 'bitrate-math', 'url-router', 'dom-focus-trap', 'debounce-queue'],
    },
  },
  {
    slug: 'cloudpulse-console',
    split: 'train',
    mega: true,
    pageUrl: 'https://console.cloudpulse.example/observability/traces',
    title: 'CloudPulse Observability Console',
    prefix: 'cp',
    subsystems: {
      metrics: ['timeseries-chart', 'promql-parser', 'anomaly-overlay', 'threshold-band', 'series-legend', 'histogram-heatmap', 'downsample-engine', 'brush-zoom'],
      logs: ['log-stream-table', 'facet-sidebar', 'json-tree-viewer', 'regex-highlighter', 'saved-queries', 'tail-follow-bar', 'export-csv'],
      traces: ['flamegraph-canvas', 'span-waterfall', 'service-map-dag', 'critical-path', 'span-attributes', 'error-stack-panel', 'latency-buckets'],
      alerts: ['incident-timeline', 'monitor-editor', 'silences-manager', 'oncall-escalation', 'webhook-tester', 'slo-burn-rate'],
      api: ['telemetry-client', 'query-batcher', 'websocket-tail', 'alert-endpoints', 'rbac-session', 'dashboard-sync'],
      state: ['time-range-store', 'workspace-filters', 'pinned-dashboards', 'alert-ack-cache', 'theme-prefs'],
      components: ['command-palette', 'split-pane', 'date-range-picker', 'copy-badge', 'status-pill', 'virtual-list'],
      lib: ['duration-format', 'bytes-format', 'color-scale', 'query-url-codec', 'ring-buffer'],
    },
  },
  {
    slug: 'codeforge-review',
    split: 'train',
    mega: true,
    pageUrl: 'https://codeforge.example/org/core/pull/4812',
    title: 'CodeForge Pull Request Review',
    prefix: 'cf',
    subsystems: {
      diff: ['unified-diff-view', 'split-diff-view', 'syntax-tokenizer', 'hunk-expander', 'word-diff-matcher', 'blame-gutter', 'binary-preview', 'whitespace-toggle'],
      review: ['inline-thread', 'suggestion-patch', 'approval-drawer', 'reviewer-assign', 'check-runs-bar', 'merge-queue-panel', 'conflict-resolver'],
      repo: ['file-tree-nav', 'branch-switcher', 'commit-graph', 'tag-releases', 'codeowners-badge', 'symbol-outline', 'blame-heatmap'],
      ci: ['pipeline-dag', 'job-log-viewer', 'artifact-browser', 'rerun-controls', 'coverage-delta', 'flaky-test-panel'],
      api: ['graphql-client', 'git-objects-api', 'review-mutations', 'sse-check-stream', 'oauth-token', 'search-index-api'],
      state: ['draft-comments', 'viewed-files-store', 'diff-prefs', 'keyboard-nav-state', 'repo-cache'],
      components: ['markdown-renderer', 'emoji-popover', 'label-picker', 'shortcut-modal', 'confirm-sheet', 'diff-minimap'],
      lib: ['patch-parser', 'relative-time', 'hash-abbrev', 'path-glob', 'clipboard-helper'],
    },
  },
  {
    slug: 'quantdesk-terminal',
    split: 'train',
    mega: true,
    pageUrl: 'https://trade.quantdesk.example/markets/BTC-USD',
    title: 'QuantDesk Trading Terminal',
    prefix: 'qd',
    subsystems: {
      orderbook: ['depth-ladder', 'spread-indicator', 'price-grouping', 'depth-chart-svg', 'trade-tape', 'imbalance-meter', 'level2-aggregator', 'liquidation-feed'],
      charting: ['candlestick-canvas', 'indicator-ema', 'volume-profile', 'crosshair-overlay', 'drawing-tools', 'timeframe-bar', 'order-markers'],
      execution: ['order-ticket', 'limit-stop-form', 'position-table', 'margin-calculator', 'risk-guardrails', 'open-orders-grid', 'fill-history'],
      portfolio: ['balance-summary', 'pnl-attribution', 'funding-rates', 'transfer-modal', 'api-key-vault', 'tax-export'],
      api: ['market-ws-feed', 'order-rest-client', 'nonce-signer', 'account-endpoints', 'heartbeat-monitor', 'snapshot-sync'],
      state: ['ticker-store', 'orderbook-state', 'user-positions', 'watchlist-prefs', 'layout-presets'],
      components: ['numeric-stepper', 'hot-button', 'alert-toast', 'dock-tabs', 'confirm-order-modal', 'connection-badge'],
      lib: ['decimal-math', 'tick-rounding', 'currency-format', 'ring-timeseries', 'throttle-frame'],
    },
  },
  {
    slug: 'skyops-dispatch',
    split: 'train',
    mega: true,
    pageUrl: 'https://ops.skyops.example/dispatch/hub/FRA',
    title: 'SkyOps Flight Dispatch Center',
    prefix: 'so',
    subsystems: {
      radar: ['airspace-map', 'flight-track-layer', 'weather-cell-overlay', 'runway-vector', 'waypoint-labels', 'altitude-filter', 'sector-boundaries', 'conflict-alert'],
      schedule: ['gantt-tail-board', 'gate-assignment', 'turnaround-timer', 'delay-propagation', 'slot-swapping', 'crew-pairing', 'standby-roster'],
      flightplan: ['route-builder', 'fuel-burn-calc', 'weight-balance', 'notam-digest', 'metar-decoder', 'alternate-airports', 'release-signoff'],
      comms: ['acars-console', 'atc-clearance-log', 'radio-presets', 'ground-crew-chat', 'pax-advisory', 'emergency-checklist'],
      api: ['adsb-stream', 'dispatch-rest', 'weather-noaa-api', 'notam-feed', 'crew-roster-api', 'audit-logger'],
      state: ['active-flights', 'gate-occupancy', 'dispatch-alerts', 'hub-selection', 'shift-handoff'],
      components: ['icao-badge', 'timeline-ruler', 'split-drawer', 'severity-chip', 'filter-pills', 'print-manifest'],
      lib: ['great-circle-math', 'zulu-clock', 'knots-convert', 'icao-validator', 'geo-projection'],
    },
  },
  {
    slug: 'dawlab-sequencer',
    split: 'train',
    mega: true,
    pageUrl: 'https://studio.dawlab.example/projects/beat-77',
    title: 'DAWLab Browser Audio Sequencer',
    prefix: 'dl',
    subsystems: {
      arranger: ['track-lanes', 'clip-region-drag', 'playhead-cursor', 'loop-brace', 'automation-curve', 'tempo-ruler', 'marker-strip', 'snap-grid'],
      pianoroll: ['note-grid-canvas', 'velocity-bars', 'scale-quantizer', 'chord-generator', 'midi-preview', 'pitch-bend-lane', 'arpeggiator'],
      mixer: ['channel-strip', 'eq-parametric', 'compressor-meter', 'reverb-send', 'master-bus-vu', 'pan-knob', 'mute-solo-matrix'],
      engine: ['audio-scheduler', 'worklet-bridge', 'sample-loader', 'synth-voice-pool', 'wav-exporter', 'midi-device-io', 'latency-calibrator'],
      api: ['project-storage-api', 'sample-pack-cdn', 'collab-crdt-ws', 'stem-render-api', 'user-presets-api'],
      state: ['transport-store', 'track-graph-state', 'selection-model', 'undo-history', 'audio-prefs'],
      components: ['rotary-knob', 'fader-slider', 'preset-browser', 'meter-led', 'transport-bar', 'export-dialog'],
      lib: ['db-gain-math', 'bpm-ticks', 'midi-note-names', 'fft-window', 'wav-header-codec'],
    },
  },
  // Standard multi-subsystem train apps (12 apps, 20-30 files each)
  {
    slug: 'poddeck-workbench',
    split: 'train',
    mega: false,
    pageUrl: 'https://app.poddeck.example/shows/tech-weekly',
    title: 'PodDeck Podcast Workbench',
    prefix: 'pd',
    subsystems: {
      episodes: ['episode-list', 'waveform-trimmer', 'chapter-editor', 'show-notes'],
      transcript: ['speaker-diarization', 'transcript-search', 'clip-highlighter', 'srt-exporter'],
      distribution: ['rss-feed-builder', 'apple-spotify-sync', 'ad-slot-markers', 'publish-scheduler'],
      api: ['media-upload-api', 'transcription-api', 'analytics-api', 'auth-client'],
      state: ['show-store', 'draft-episode-cache', 'upload-progress'],
      components: ['audio-scrubber', 'tag-input', 'modal-sheet'],
      lib: ['duration-parser', 'rss-xml-escape'],
    },
  },
  {
    slug: 'boardcanvas-collab',
    split: 'train',
    mega: false,
    pageUrl: 'https://canvas.boardcanvas.example/room/design-sync',
    title: 'BoardCanvas Collaborative Whiteboard',
    prefix: 'bc',
    subsystems: {
      canvas: ['viewport-camera', 'shape-renderer', 'connector-arrows', 'sticky-notes', 'freehand-ink'],
      collab: ['presence-cursors', 'crdt-sync-client', 'comment-pins', 'follow-presenter'],
      toolbar: ['tool-palette', 'color-swatches', 'alignment-guides', 'layer-panel'],
      api: ['room-websocket', 'snapshot-rest-api', 'export-svg-api', 'invite-links-api'],
      state: ['scene-graph-store', 'selection-bounds', 'history-stack'],
      components: ['zoom-controls', 'share-dialog', 'context-menu'],
      lib: ['matrix-2d', 'bezier-hit-test'],
    },
  },
  {
    slug: 'medicare-telehealth',
    split: 'train',
    mega: false,
    pageUrl: 'https://portal.medicare.example/consult/visit-402',
    title: 'TeleCare Clinical Portal',
    prefix: 'tc',
    subsystems: {
      consult: ['video-call-room', 'vitals-sidebar', 'clinical-notes', 'prescription-pad'],
      schedule: ['appointment-calendar', 'waiting-room-queue', 'intake-questionnaire', 'reminder-sms'],
      records: ['lab-results-table', 'allergy-badges', 'immunization-log', 'imaging-viewer'],
      api: ['fhir-client', 'webrtc-signaling', 'pharmacy-erx-api', 'hipaa-audit-api'],
      state: ['patient-chart-store', 'call-media-state', 'clinic-session'],
      components: ['consent-modal', 'status-banner', 'search-patients'],
      lib: ['dosage-calculator', 'icd10-validator'],
    },
  },
  {
    slug: 'parcelgrid-logistics',
    split: 'train',
    mega: false,
    pageUrl: 'https://hub.parcelgrid.example/routes/depot-west',
    title: 'ParcelGrid Logistics Hub',
    prefix: 'pg',
    subsystems: {
      routing: ['route-optimizer', 'stop-sequence-list', 'geofence-map', 'eta-predictor'],
      warehouse: ['barcode-scanner', 'bay-allocation', 'manifest-packer', 'weight-scale'],
      fleet: ['driver-dispatch', 'vehicle-telemetry', 'fuel-efficiency', 'proof-of-delivery'],
      api: ['tracking-rest-api', 'gps-stream-ws', 'carrier-label-api', 'customs-api'],
      state: ['shipment-store', 'depot-inventory', 'driver-shifts'],
      components: ['label-preview', 'priority-tag', 'route-drawer'],
      lib: ['haversine-distance', 'tracking-checksum'],
    },
  },
  {
    slug: 'pantrychef-planner',
    split: 'train',
    mega: false,
    pageUrl: 'https://cook.pantrychef.example/week/2026-w50',
    title: 'PantryChef Meal Planner',
    prefix: 'pc',
    subsystems: {
      recipes: ['recipe-browser', 'ingredient-scaler', 'step-timer-bar', 'nutrition-panel'],
      planner: ['weekly-meal-grid', 'macro-targets', 'leftover-tracker', 'prep-checklist'],
      grocery: ['aisle-grouper', 'pantry-inventory', 'store-price-compare', 'cart-export'],
      api: ['recipe-search-api', 'barcode-food-api', 'grocery-sync-api', 'user-profile-api'],
      state: ['meal-plan-store', 'dietary-prefs', 'shopping-list-state'],
      components: ['serving-stepper', 'allergen-chip', 'recipe-modal'],
      lib: ['unit-conversions', 'fraction-format'],
    },
  },
  {
    slug: 'lumina-darkroom',
    split: 'train',
    mega: false,
    pageUrl: 'https://edit.lumina.example/catalog/roll-18',
    title: 'Lumina RAW Photo Darkroom',
    prefix: 'lm',
    subsystems: {
      develop: ['tone-curve-editor', 'hsl-color-wheels', 'exposure-sliders', 'lens-correction', 'crop-straighten'],
      catalog: ['filmstrip-grid', 'exif-inspector', 'star-rating-filter', 'collection-tree'],
      render: ['webgl-shader-pipe', 'histogram-rgb', 'before-after-split', 'jpeg-icc-export'],
      api: ['raw-asset-loader', 'preset-library-api', 'cloud-catalog-sync', 'share-gallery-api'],
      state: ['edit-recipe-store', 'active-photo-state', 'export-queue'],
      components: ['precision-slider', 'loupe-magnifier', 'preset-popover'],
      lib: ['colorspace-lab', 'exif-rational'],
    },
  },
  {
    slug: 'folio-library',
    split: 'train',
    mega: false,
    pageUrl: 'https://read.folio.example/shelf/sci-fi',
    title: 'Folio Digital Book Catalog',
    prefix: 'fl',
    subsystems: {
      reader: ['epub-paginator', 'highlight-annotator', 'typography-drawer', 'bookmark-ribbon'],
      catalog: ['bookshelf-grid', 'isbn-lookup', 'reading-challenge', 'series-tracker'],
      social: ['book-club-notes', 'review-composer', 'quote-card-share', 'friend-activity'],
      api: ['openlibrary-api', 'sync-progress-api', 'annotations-rest', 'auth-session-api'],
      state: ['library-store', 'reader-settings', 'offline-chapters'],
      components: ['progress-ring', 'genre-pills', 'toc-sidebar'],
      lib: ['cfi-locator', 'reading-time-est'],
    },
  },
  {
    slug: 'domotics-smarthome',
    split: 'train',
    mega: false,
    pageUrl: 'https://home.domotics.example/rooms/living-room',
    title: 'Domotics Smart Home Hub',
    prefix: 'dm',
    subsystems: {
      devices: ['light-dimmer-card', 'thermostat-dial', 'lock-security-tile', 'camera-live-feed'],
      automations: ['scene-builder', 'trigger-rule-graph', 'schedule-cron-ui', 'presence-modes'],
      energy: ['solar-inverter-chart', 'tariff-cost-meter', 'appliance-breakdown', 'battery-reserve'],
      api: ['mqtt-bridge-ws', 'matter-device-api', 'energy-meter-api', 'local-hub-auth'],
      state: ['device-twin-store', 'room-floorplan', 'alert-notifications'],
      components: ['color-temp-slider', 'device-badge', 'quick-scene-bar'],
      lib: ['kelvin-to-rgb', 'kwh-cost-math'],
    },
  },
  {
    slug: 'arenabracket-esports',
    split: 'train',
    mega: false,
    pageUrl: 'https://live.arenabracket.example/events/winter-major',
    title: 'ArenaBracket Esports Hub',
    prefix: 'ab',
    subsystems: {
      bracket: ['double-elim-tree', 'swiss-standings', 'match-seed-editor', 'series-scoreboard'],
      match: ['live-draft-overlay', 'player-kda-table', 'map-veto-picker', 'replay-timeline'],
      broadcast: ['lower-third-ctl', 'caster-notes', 'sponsor-rotation', 'countdown-clock'],
      api: ['tournament-rest', 'live-score-ws', 'steam-riot-sync', 'team-roster-api'],
      state: ['bracket-store', 'live-match-state', 'pickem-predictions'],
      components: ['team-crest', 'bo5-pip-bar', 'schedule-card'],
      lib: ['elo-rating-calc', 'tiebreaker-sort'],
    },
  },
  {
    slug: 'curator-audioguide',
    split: 'train',
    mega: false,
    pageUrl: 'https://guide.curator.example/wings/impressionism',
    title: 'Curator Museum Audio Guide',
    prefix: 'cm',
    subsystems: {
      tour: ['floorplan-waypoints', 'artwork-stop-card', 'beacon-proximity', 'accessibility-mode'],
      audio: ['narration-player', 'transcript-sync', 'ambient-ducking', 'language-switcher'],
      collection: ['zoom-artwork-viewer', 'provenance-timeline', 'related-works', 'saved-favorites'],
      api: ['exhibit-cms-api', 'audio-cdn-client', 'visitor-feedback-api', 'ticket-qr-api'],
      state: ['tour-progress-store', 'offline-exhibit-pack', 'locale-prefs'],
      components: ['stop-number-pad', 'audio-mini-bar', 'map-pin-popup'],
      lib: ['rssi-distance', 'multilingual-sort'],
    },
  },
  {
    slug: 'dealstream-crm',
    split: 'train',
    mega: false,
    pageUrl: 'https://app.dealstream.example/pipeline/enterprise',
    title: 'DealStream Sales CRM',
    prefix: 'ds',
    subsystems: {
      pipeline: ['kanban-stage-board', 'forecast-rollup', 'deal-drawer', 'win-probability'],
      contacts: ['account-directory', 'email-activity-log', 'org-chart-view', 'lead-scoring'],
      quotes: ['line-item-builder', 'discount-approval', 'pdf-proposal-gen', 'esign-status'],
      api: ['crm-graphql-api', 'mailbox-sync-api', 'enrichment-api', 'billing-webhook-api'],
      state: ['deals-store', 'pipeline-filters', 'rep-quota-cache'],
      components: ['currency-input', 'stage-pill', 'activity-timeline'],
      lib: ['arr-mrr-calc', 'fiscal-quarter'],
    },
  },
  {
    slug: 'scholaria-citations',
    split: 'train',
    mega: false,
    pageUrl: 'https://app.scholaria.example/papers/ml-2026',
    title: 'Scholaria Citation Manager',
    prefix: 'scx',
    subsystems: {
      library: ['paper-table', 'folder-collections', 'duplicate-merger', 'tag-taxonomy'],
      pdf: ['pdf-page-viewer', 'margin-annotations', 'figure-extractor', 'reference-linker'],
      cite: ['bibtex-exporter', 'csl-formatter', 'doi-resolver', 'citation-graph'],
      api: ['crossref-api', 'arxiv-fetcher', 'sync-vault-api', 'collab-group-api'],
      state: ['references-store', 'active-paper-state', 'citation-style-prefs'],
      components: ['author-chips', 'quick-cite-modal', 'search-facets'],
      lib: ['bibtex-parser', 'author-name-norm'],
    },
  },

  // ===================== HELD-OUT EVAL (6 apps; 2 mega) =====================
  {
    slug: 'weatherpulse-radar',
    split: 'eval',
    mega: true,
    pageUrl: 'https://radar.weatherpulse.example/station/KDEN',
    title: 'WeatherPulse Doppler Radar Station',
    prefix: 'wp',
    subsystems: {
      radar: ['doppler-tile-canvas', 'reflectivity-legend', 'velocity-couplet', 'storm-cell-tracker', 'loop-animator', 'cone-projection', 'lightning-strikes', 'elevation-tilt'],
      forecast: ['hourly-meteogram', 'seven-day-cards', 'wind-barb-layer', 'uv-air-quality', 'dewpoint-curve', 'precipitation-prob', 'sunrise-twilight'],
      alerts: ['nws-warning-polygon', 'watch-banner', 'siren-push-rules', 'impact-checklist', 'shelter-locator', 'severity-matrix'],
      stations: ['mesonet-markers', 'barometer-gauge', 'anemometer-rose', 'rain-gauge-log', 'sensor-calibration', 'station-compare'],
      api: ['nexrad-tile-api', 'nws-alerts-rest', 'buoy-telemetry-ws', 'geos-satellite-api', 'geocode-zip-api', 'station-history-api'],
      state: ['saved-locations', 'radar-layer-store', 'unit-system-prefs', 'alert-subscriptions', 'playback-frame-state'],
      components: ['layer-drawer', 'compass-rose', 'alert-toast', 'location-search', 'time-scrubber', 'metric-tile'],
      lib: ['heat-index-math', 'pressure-trend', 'beaufort-scale', 'mercator-tile-xy', 'dbz-color-ramp'],
    },
  },
  {
    slug: 'sprintboard-tracker',
    split: 'eval',
    mega: true,
    pageUrl: 'https://app.sprintboard.example/team/platform/cycle/42',
    title: 'SprintBoard Engineering Issue Tracker',
    prefix: 'sb',
    subsystems: {
      issues: ['issue-list-view', 'issue-detail-pane', 'subtask-checklist', 'priority-triage', 'label-taxonomy', 'relation-links', 'bulk-action-bar', 'template-picker'],
      cycles: ['sprint-burndown', 'velocity-chart', 'capacity-planner', 'carryover-review', 'scope-creep-alert', 'cycle-retro-notes', 'milestone-roadmap'],
      board: ['swimlane-columns', 'card-drag-drop', 'wip-limit-guard', 'quick-create-card', 'assignee-filter', 'epic-rollup-bar'],
      inbox: ['notification-feed', 'mention-triage', 'snooze-scheduler', 'subscription-toggle', 'digest-preview', 'read-marker'],
      api: ['sync-delta-ws', 'issue-graphql-api', 'github-pr-bridge', 'slack-webhook-api', 'attachment-s3-api', 'search-rpc-client'],
      state: ['issue-entity-store', 'active-cycle-state', 'view-filter-prefs', 'optimistic-queue', 'keyboard-shortcuts'],
      components: ['command-k-menu', 'status-icon-picker', 'markdown-editor', 'user-avatar-stack', 'date-popover', 'toast-undo'],
      lib: ['story-point-math', 'issue-key-parser', 'working-days-calc', 'fuzzy-ranker', 'lexorank-order'],
    },
  },
  {
    slug: 'kitchenpos-terminal',
    split: 'eval',
    mega: false,
    pageUrl: 'https://pos.kitchenpos.example/floor/dining-main',
    title: 'KitchenPOS Restaurant Terminal',
    prefix: 'kp',
    subsystems: {
      floor: ['table-layout-map', 'seat-course-split', 'server-sections', 'waitlist-queue'],
      kds: ['ticket-bump-bar', 'prep-station-grid', 'all-day-counts', 'expo-recall-drawer'],
      checkout: ['check-splitter', 'tip-calculator', 'card-reader-bridge', 'receipt-printer'],
      api: ['pos-orders-api', 'kds-socket-stream', 'payment-gateway-api', 'menu-inventory-api'],
      state: ['open-checks-store', 'menu-86-cache', 'shift-drawer-state'],
      components: ['modifier-modal', 'numpad-overlay', 'allergy-alert-pill'],
      lib: ['tax-gratuity-math', 'ticket-age-timer'],
    },
  },
  {
    slug: 'metroline-transit',
    split: 'eval',
    mega: false,
    pageUrl: 'https://ride.metroline.example/lines/blue-express',
    title: 'MetroLine Transit Planner',
    prefix: 'ml',
    subsystems: {
      planner: ['trip-itinerary', 'transfer-walk-leg', 'fare-zone-calc', 'accessibility-route'],
      live: ['vehicle-map-pins', 'headway-countdown', 'service-disruptions', 'crowding-meter'],
      timetables: ['stop-schedule-grid', 'line-diagram-svg', 'first-last-train', 'holiday-calendar'],
      api: ['gtfs-rt-stream', 'routing-engine-api', 'fare-pass-api', 'alerts-rss-client'],
      state: ['favorite-stops', 'active-trip-store', 'commute-alerts'],
      components: ['line-badge', 'stop-autocomplete', 'delay-chip'],
      lib: ['gtfs-time-parse', 'fare-cap-calc'],
    },
  },
  {
    slug: 'patchbay-synth',
    split: 'eval',
    mega: false,
    pageUrl: 'https://rack.patchbay.example/patches/acid-bass',
    title: 'PatchBay Modular Synth',
    prefix: 'pb',
    subsystems: {
      rack: ['oscillator-module', 'ladder-filter', 'adsr-envelope', 'lfo-modulator', 'step-sequencer'],
      cables: ['patch-cord-svg', 'jack-hit-detect', 'signal-scope-wave', 'cv-attenuverter'],
      audio: ['webaudio-graph', 'clock-divider', 'midi-learn-map', 'preset-bank-io'],
      api: ['patch-library-api', 'community-share-api', 'audio-demo-upload'],
      state: ['rack-topology-store', 'knob-param-state', 'midi-cc-bindings'],
      components: ['eurorack-knob', 'led-jack-port', 'module-browser'],
      lib: ['v-per-oct-math', 'semitone-ratio'],
    },
  },
  {
    slug: 'podcastnet-cms',
    split: 'eval',
    mega: false,
    pageUrl: 'https://cms.podcastnet.example/network/campaigns',
    title: 'PodcastNet Ad & Show CMS',
    prefix: 'pn',
    subsystems: {
      campaigns: ['flight-calendar', 'impression-pacing', 'sponsor-read-script', 'geo-targeting'],
      shows: ['network-roster', 'episode-feed-audit', 'host-revenue-split', 'dynamic-ad-slots'],
      reports: ['download-attribution', 'listen-through-chart', 'advertiser-pdf-deck', 'cohort-retention'],
      api: ['adserver-rest-api', 'iab-metrics-api', 'billing-payout-api', 'sso-auth-client'],
      state: ['campaign-store', 'network-filter-state', 'report-date-range'],
      components: ['cpm-calculator', 'status-pill', 'flight-drawer'],
      lib: ['iab-cpm-math', 'iso-week-range'],
    },
  },
];

function pascal(slug) {
  return slug.split(/[-_]/).filter(Boolean).map((s) => s[0].toUpperCase() + s.slice(1)).join('');
}

function camel(slug) {
  const p = pascal(slug);
  return p ? p[0].toLowerCase() + p.slice(1) : 'mod';
}

function generateVendorFiles(appDir) {
  const nm = path.join(appDir, 'node_modules');
  fs.mkdirSync(path.join(nm, 'nano-signals'), { recursive: true });
  fs.mkdirSync(path.join(nm, 'tiny-router'), { recursive: true });
  fs.writeFileSync(path.join(nm, 'nano-signals', 'package.json'), JSON.stringify({ name: 'nano-signals', version: '1.2.0', main: 'index.js', module: 'index.js' }));
  fs.writeFileSync(path.join(nm, 'nano-signals', 'index.js'), `
export function createSignal(initialValue) {
  let current = initialValue;
  const listeners = new Set();
  return {
    get() { return current; },
    set(next) {
      if (Object.is(current, next)) return;
      current = next;
      for (const fn of listeners) fn(current);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
export function createComputed(source, project) {
  const derived = createSignal(project(source.get()));
  source.subscribe((val) => derived.set(project(val)));
  return derived;
}
`);
  fs.writeFileSync(path.join(nm, 'tiny-router', 'package.json'), JSON.stringify({ name: 'tiny-router', version: '2.0.1', main: 'index.js', module: 'index.js' }));
  fs.writeFileSync(path.join(nm, 'tiny-router', 'index.js'), `
export function matchRoutePattern(pattern, pathname) {
  const pSegs = String(pattern || '').split('/').filter(Boolean);
  const aSegs = String(pathname || '').split('/').filter(Boolean);
  if (pSegs.length !== aSegs.length) return null;
  const params = {};
  for (let i = 0; i < pSegs.length; i++) {
    if (pSegs[i].startsWith(':')) params[pSegs[i].slice(1)] = decodeURIComponent(aSegs[i]);
    else if (pSegs[i] !== aSegs[i]) return null;
  }
  return params;
}
export function buildQueryString(obj) {
  return Object.entries(obj || {}).filter(([, v]) => v != null && v !== '').map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v))).join('&');
}
`);
}

function generateModuleCode({ app, subsystem, modSlug, peerImports, libImport }) {
  const fnBase = camel(modSlug);
  const clsName = `${pascal(subsystem)}${pascal(modSlug)}`;
  const prefix = app.prefix;
  const isApi = subsystem === 'api';
  const isState = subsystem === 'state';
  const isLib = subsystem === 'lib';
  const isUi = !isApi && !isState && !isLib;

  const lines = [];
  if (isState) lines.push(`import { createSignal } from 'nano-signals';`);
  if (isApi || isLib) lines.push(`import { buildQueryString, matchRoutePattern } from 'tiny-router';`);
  if (libImport) lines.push(`import { ${libImport.fn} } from '${libImport.rel}';`);
  for (const imp of peerImports) {
    lines.push(`import { ${imp.fn} } from '${imp.rel}';`);
  }

  lines.push(`/** ${app.title}: ${subsystem} / ${modSlug.replace(/-/g, ' ')} module. */`);
  lines.push(`const MODULE_TAG = '${prefix}:${subsystem}:${modSlug}';`);

  if (isApi) {
    const endpoint = `/api/v1/${app.slug.split('-')[0]}/${modSlug}`;
    lines.push(`const ENDPOINT_URL = '${endpoint}';`);
    lines.push(`export async function ${fnBase}Request(params, authToken) {`);
    lines.push(`  const qs = buildQueryString({ ...params, source: MODULE_TAG });`);
    lines.push(`  const url = ENDPOINT_URL + (qs ? '?' + qs : '');`);
    lines.push(`  const res = await fetch(url, { method: 'POST', headers: { 'X-App-Module': MODULE_TAG, Authorization: 'Bearer ' + String(authToken || '') }, body: JSON.stringify(params || {}) });`);
    lines.push(`  if (!res.ok) throw new Error('${modSlug} request failed: ' + res.status);`);
    lines.push(`  return res.json();`);
    lines.push(`}`);
    lines.push(`export function ${fnBase}NormalizePayload(raw) {`);
    lines.push(`  const items = Array.isArray(raw?.items) ? raw.items : [];`);
    lines.push(`  return { endpoint: ENDPOINT_URL, count: items.length, items: items.map((entry, idx) => ({ id: entry.id || idx, tag: MODULE_TAG, score: Number(entry.score || 0) })) };`);
    lines.push(`}`);
    lines.push(`export function ${fnBase}MatchRoute(pathname) { return matchRoutePattern('/${subsystem}/:id', pathname); }`);
  } else if (isState) {
    const storageKey = `${prefix}.${subsystem}.${modSlug}`;
    lines.push(`const STORAGE_KEY = '${storageKey}';`);
    lines.push(`const ${fnBase}Signal = createSignal({ ready: false, version: 1, entries: [], activeId: null });`);
    lines.push(`export function ${fnBase}LoadState() {`);
    lines.push(`  try {`);
    lines.push(`    const raw = localStorage.getItem(STORAGE_KEY);`);
    lines.push(`    if (raw) { const parsed = JSON.parse(raw); ${fnBase}Signal.set({ ...parsed, ready: true }); }`);
    lines.push(`  } catch (err) { console.warn('${storageKey} load failed', err); }`);
    lines.push(`  return ${fnBase}Signal.get();`);
    lines.push(`}`);
    lines.push(`export function ${fnBase}SaveState(patch) {`);
    lines.push(`  const next = { ...${fnBase}Signal.get(), ...patch, updatedAt: Date.now() };`);
    lines.push(`  ${fnBase}Signal.set(next);`);
    lines.push(`  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); } catch {}`);
    lines.push(`  return next;`);
    lines.push(`}`);
    lines.push(`export function ${fnBase}Subscribe(listener) { return ${fnBase}Signal.subscribe(listener); }`);
  } else if (isLib) {
    lines.push(`export function ${fnBase}Compute(input, factor = 1) {`);
    lines.push(`  const base = Number(input || 0) * Number(factor || 1);`);
    lines.push(`  const rounded = Math.round(base * 1000) / 1000;`);
    lines.push(`  return { module: MODULE_TAG, value: rounded, label: '${modSlug}:' + rounded.toFixed(2) };`);
    lines.push(`}`);
    lines.push(`export function ${fnBase}ParseBatch(records) {`);
    lines.push(`  const qs = buildQueryString({ mod: MODULE_TAG, n: (records || []).length });`);
    lines.push(`  return (records || []).filter(Boolean).map((rec, i) => ({ idx: i, key: '${modSlug}-' + i, qs, raw: String(rec) }));`);
    lines.push(`}`);
  } else {
    // Rich UI / feature module with custom element / DOM selectors / peer calls
    const selector = `.${prefix}-${subsystem}-${modSlug}`;
    const customTag = `${prefix}-${modSlug}`.replace(/[^a-z0-9-]/g, '-').slice(0, 38);
    lines.push(`const ROOT_SELECTOR = '${selector}';`);
    lines.push(`export class ${clsName}Controller {`);
    lines.push(`  constructor(container, opts = {}) {`);
    lines.push(`    this.container = container;`);
    lines.push(`    this.opts = opts;`);
    lines.push(`    this.active = false;`);
    lines.push(`    this.items = [];`);
    lines.push(`  }`);
    lines.push(`  mount(records) {`);
    lines.push(`    this.active = true;`);
    lines.push(`    this.items = Array.isArray(records) ? records.slice(0, 50) : [];`);
    lines.push(`    const root = this.container || (typeof document !== 'undefined' ? document.querySelector(ROOT_SELECTOR) : null);`);
    lines.push(`    if (root && typeof document !== 'undefined') {`);
    lines.push(`      const el = document.createElement('section');`);
    lines.push(`      el.className = '${prefix}-${subsystem}-${modSlug}';`);
    lines.push(`      el.setAttribute('data-subsystem', '${subsystem}');`);
    lines.push(`      el.setAttribute('data-widget', '${customTag}');`);
    lines.push(`      el.textContent = '${app.title} — ${subsystem}/${modSlug} (' + this.items.length + ')';`);
    lines.push(`      el.addEventListener('click', (ev) => this.handleAction(ev));`);
    lines.push(`      root.appendChild(el);`);
    lines.push(`    }`);
    lines.push(`    return this.items.length;`);
    lines.push(`  }`);
    lines.push(`  handleAction(event) {`);
    lines.push(`    const detail = { module: MODULE_TAG, selector: ROOT_SELECTOR, target: event?.type || 'click', count: this.items.length };`);
    if (libImport) lines.push(`    detail.metric = ${libImport.fn}(this.items.length, 1.5);`);
    for (const imp of peerImports) {
      lines.push(`    detail['${imp.fn}'] = typeof ${imp.fn} === 'function' ? ${imp.fn}(detail) : null;`);
    }
    lines.push(`    return detail;`);
    lines.push(`  }`);
    lines.push(`}`);
    lines.push(`export function ${fnBase}Init(container, initialItems) {`);
    lines.push(`  const ctrl = new ${clsName}Controller(container, { tag: '${customTag}' });`);
    lines.push(`  ctrl.mount(initialItems || [{ id: '${modSlug}-1', label: '${subsystem} ${modSlug}' }]);`);
    lines.push(`  return ctrl;`);
    lines.push(`}`);
    lines.push(`if (typeof customElements !== 'undefined' && !customElements.get('${customTag}')) {`);
    lines.push(`  class CustomWidget extends HTMLElement { connectedCallback() { this.dataset.ready = '${modSlug}'; } }`);
    lines.push(`  try { customElements.define('${customTag}', CustomWidget); } catch {}`);
    lines.push(`}`);
  }

  return lines.join('\n') + '\n';
}

async function buildApp(app) {
  const appDir = path.join(OUT_ROOT, app.split, app.slug);
  const srcDir = path.join(appDir, 'src');
  const distIifeDir = path.join(appDir, 'dist-iife');
  const distEsmDir = path.join(appDir, 'dist-esm');
  fs.rmSync(appDir, { recursive: true, force: true });
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(distIifeDir, { recursive: true });
  fs.mkdirSync(distEsmDir, { recursive: true });

  generateVendorFiles(appDir);

  const libMods = app.subsystems.lib || [];
  const apiMods = app.subsystems.api || [];
  const stateMods = app.subsystems.state || [];
  const allEntries = [];
  const subsystemEntrypoints = {};

  for (const [subsystem, modList] of Object.entries(app.subsystems)) {
    const subDir = path.join(srcDir, subsystem);
    fs.mkdirSync(subDir, { recursive: true });
    const subExports = [];

    for (let i = 0; i < modList.length; i++) {
      const modSlug = modList[i];
      const filePath = path.join(subDir, `${modSlug}.js`);
      const peerImports = [];
      // Wire intra-subsystem chain so call graph faithfully reflects subsystem boundaries
      if (i > 0) {
        const prevSlug = modList[i - 1];
        const prevFn = subsystem === 'api' ? `${camel(prevSlug)}NormalizePayload`
          : subsystem === 'state' ? `${camel(prevSlug)}LoadState`
          : subsystem === 'lib' ? `${camel(prevSlug)}Compute`
          : `${camel(prevSlug)}Init`;
        peerImports.push({ fn: prevFn, rel: `./${prevSlug}.js` });
      }
      // Wire cross-layer feature edges (UI -> state + api + lib)
      let libImport = null;
      if (subsystem !== 'lib' && libMods.length) {
        const lm = libMods[i % libMods.length];
        libImport = { fn: `${camel(lm)}Compute`, rel: `../lib/${lm}.js` };
      }
      if (subsystem !== 'api' && subsystem !== 'state' && subsystem !== 'lib') {
        if (stateMods.length && i % 2 === 0) {
          const sm = stateMods[i % stateMods.length];
          peerImports.push({ fn: `${camel(sm)}LoadState`, rel: `../state/${sm}.js` });
        }
        if (apiMods.length && i % 3 === 0) {
          const am = apiMods[i % apiMods.length];
          peerImports.push({ fn: `${camel(am)}NormalizePayload`, rel: `../api/${am}.js` });
        }
      }

      const code = generateModuleCode({ app, subsystem, modSlug, peerImports, libImport });
      fs.writeFileSync(filePath, code);
      const primaryFn = subsystem === 'api' ? `${camel(modSlug)}Request`
        : subsystem === 'state' ? `${camel(modSlug)}LoadState`
        : subsystem === 'lib' ? `${camel(modSlug)}Compute`
        : `${camel(modSlug)}Init`;
      subExports.push({ modSlug, primaryFn, rel: `./${subsystem}/${modSlug}.js` });
      allEntries.push({ subsystem, modSlug, primaryFn, rel: `./${subsystem}/${modSlug}.js`, relFromRoot: `src/${subsystem}/${modSlug}.js` });
    }
    subsystemEntrypoints[subsystem] = subExports;
  }

  // Write main app entry that wires every subsystem so tree-shaking retains all modules.
  const entryLines = [
    ...allEntries.map((e, idx) => `import { ${e.primaryFn} as fn_${idx} } from '${e.rel}';`),
    `export function bootstrap${pascal(app.slug)}(rootEl) {`,
    `  const registry = {};`,
    ...allEntries.map((e, idx) => `  registry['${e.subsystem}/${e.modSlug}'] = fn_${idx};`),
    `  if (typeof window !== 'undefined') window.__APP_${app.prefix.toUpperCase()}__ = { rootEl, registry };`,
    `  return registry;`,
    `}`,
    `if (typeof document !== 'undefined') bootstrap${pascal(app.slug)}(document.body);`,
  ];
  const mainEntry = path.join(srcDir, 'index.js');
  fs.writeFileSync(mainEntry, entryLines.join('\n') + '\n');

  // Realistic HTML outline for DOM context
  const html = [
    `<!doctype html><html><head><title>${app.title}</title></head><body>`,
    `<header class="${app.prefix}-topbar"><nav data-app="${app.slug}">${Object.keys(app.subsystems).map((s) => `<a href="/${s}">${s}</a>`).join('')}</nav></header>`,
    `<main id="app-root">`,
    ...allEntries.slice(0, 16).map((e) => `  <section class="${app.prefix}-${e.subsystem}-${e.modSlug}" data-subsystem="${e.subsystem}"></section>`),
    `</main></body></html>`,
  ].join('\n');
  fs.writeFileSync(path.join(appDir, 'index.html'), html);

  const bundles = [];

  // Build 1: Minified single-file IIFE bundle (exercises mega-bundle + 1-shot Architect)
  const iifeOut = path.join(distIifeDir, `${app.slug}.bundle.js`);
  await esbuild.build({
    entryPoints: [mainEntry],
    bundle: true,
    minify: true,
    sourcemap: true,
    format: 'iife',
    globalName: `App_${app.prefix}`,
    target: 'es2020',
    outfile: iifeOut,
    absWorkingDir: appDir,
  });
  bundles.push({
    file: path.relative(appDir, iifeOut),
    map: path.relative(appDir, `${iifeOut}.map`),
    format: 'esbuild_iife',
    siblingBundles: [],
  });

  // Build 2: Multi-chunk ESM build with code-splitting across subsystem entrypoints
  const splitEntries = {};
  for (const [sub, exps] of Object.entries(subsystemEntrypoints)) {
    if (sub === 'lib') continue;
    const subEntry = path.join(srcDir, `_entry_${sub}.js`);
    fs.writeFileSync(subEntry, exps.map((e, idx) => `import { ${e.primaryFn} as s_${idx} } from './${sub}/${e.modSlug}.js';\nexport const exp_${idx} = s_${idx};`).join('\n') + '\n');
    splitEntries[sub] = subEntry;
  }
  await esbuild.build({
    entryPoints: splitEntries,
    bundle: true,
    splitting: true,
    minify: true,
    sourcemap: true,
    format: 'esm',
    target: 'es2020',
    outdir: distEsmDir,
    absWorkingDir: appDir,
  });
  const esmFiles = fs.readdirSync(distEsmDir).filter((f) => f.endsWith('.js')).sort();
  for (const f of esmFiles) {
    const full = path.join(distEsmDir, f);
    if (!fs.existsSync(`${full}.map`)) continue;
    bundles.push({
      file: path.relative(appDir, full),
      map: path.relative(appDir, `${full}.map`),
      format: 'esbuild_esm_split',
      siblingBundles: esmFiles.filter((x) => x !== f),
    });
  }

  const meta = {
    slug: app.slug,
    split: app.split,
    mega: Boolean(app.mega),
    title: app.title,
    pageUrl: app.pageUrl,
    source_file_count: allEntries.length,
    subsystems: Object.keys(app.subsystems),
    html,
    bundles,
  };
  fs.writeFileSync(path.join(appDir, 'meta.json'), JSON.stringify(meta, null, 2));
  return meta;
}

const manifest = [];
for (const app of APP_SPECS) {
  const m = await buildApp(app);
  manifest.push({
    slug: m.slug,
    split: m.split,
    mega: m.mega,
    source_file_count: m.source_file_count,
    subsystems: m.subsystems.length,
    bundles: m.bundles.length,
  });
  console.log(`Built [${m.split}${m.mega ? '/mega' : ''}] ${m.slug}: ${m.source_file_count} src files, ${m.bundles.length} bundles`);
}
fs.writeFileSync(path.join(OUT_ROOT, 'manifest.json'), JSON.stringify({ apps: manifest }, null, 2));
console.log(`DONE: built ${manifest.length} multi-subsystem SPAs into ${OUT_ROOT}`);
