"""The v0 comparison/summary scripts label CSP runs as naming-track experiments and keep old runs unchanged."""
import contextlib
import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / 'scripts'
sys.path.insert(0, str(SCRIPTS))


def load(name):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


summarize = load('summarize_benchmark_v0')
compare = load('compare_benchmark_v0')

FAMILIES = [f'family-{i}' for i in range(8)]
PROFILES = ['minified', 'compiled', 'obfuscated']
LABEL = 'Naming-track CSP experiment (use_csp=true). Not a source-project result.'


def naming(f1):
    row = {'renameCoverage': 0.5, 'exactMatch': 0.25, 'subtokenF1': f1, 'unobserved': 1, 'grounded': 10}
    return {'totals': row, 'byFamily': {f: {**row, 'subtokenF1': f1 + i / 100} for i, f in enumerate(FAMILIES)},
            'byProfile': {p: row for p in PROFILES}, 'familyMacro': row}


def summary(f1, configured=None):
    result = {'model': 'm', 'runtime': 'commit', 'naming': naming(f1), 'browser': '1', 'manifestSha256': 'm' * 64,
              'qualificationSha256': 'q' * 64, 'request': {'use_csp': bool(configured and configured['use_csp']), 'timeoutMs': 120000},
              'cases': 24, 'verified': 24, 'browserPassed': 24, 'errors': 0}
    if configured:
        result.update({
            'configuration': {'name': configured['name'], 'source': 'cli'}, 'track': 'naming',
            'experiment': configured['experiment'], 'sourceProjectResult': False, 'label': configured['label']})
    return result


def make_run(directory, configured):
    directory.mkdir(parents=True)
    labels = summarize.LABELS
    results = {}
    for label, f1 in zip(labels, [0.4, 0.1]):
        folder = directory / label
        folder.mkdir()
        rows = [{'id': f'{f}-{p}', 'family': f, 'profile': p, 'responses': [{'result': {'latency_ms': 5, 'tokens': 7}}]}
                for f in FAMILIES for p in PROFILES]
        (folder / 'results.jsonl').write_text(''.join(json.dumps(row) + '\n' for row in rows))
        results[label] = summary(f1, configured)
    (directory / 'comparison.json').write_text(json.dumps({
        'runtime_unchanged': True, 'results': results, 'metadata': {'runtime_commit': 'commit', 'runtime_hashes': {}}}))


class ReportTests(unittest.TestCase):
    def run_summary(self, configured, config):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            (tmp / 'benchmarks').mkdir()
            (tmp / 'docs').mkdir()
            suffix = '' if config == 'csp-off' else '-' + config
            run = tmp / '.local' / ('benchmark-comparison-v11-base' + suffix)
            make_run(run, configured)
            saved = {name: getattr(summarize, name) for name in ['REPO', 'RUN', 'CONFIGURATION', 'SUFFIX']}
            try:
                summarize.REPO, summarize.RUN, summarize.CONFIGURATION, summarize.SUFFIX = tmp, run, config, suffix
                with contextlib.redirect_stdout(io.StringIO()):
                    summarize.main()
            finally:
                for name, value in saved.items():
                    setattr(summarize, name, value)
            outputs = {p.relative_to(tmp).as_posix(): p.read_text() for p in tmp.rglob('*') if p.is_file() and 'results.jsonl' not in p.name
                       and p.parent.name not in summarize.LABELS and p.name != 'comparison.json'}
            return outputs

    def test_legacy_summaries_publish_without_new_fields_under_the_historical_names(self):
        outputs = self.run_summary(None, 'csp-off')
        self.assertEqual(set(outputs), {'benchmarks/results/v0-athelas-v11-vs-inkling-mini.json', 'docs/benchmarks/v0-athelas-v11-vs-inkling-mini.md'})
        report = json.loads(outputs['benchmarks/results/v0-athelas-v11-vs-inkling-mini.json'])
        for key in ['configuration', 'track', 'experiment', 'sourceProjectResult', 'label']:
            self.assertNotIn(key, report)
        self.assertEqual(report['request'], {'use_csp': False, 'timeoutMs': 120000})
        markdown = outputs['docs/benchmarks/v0-athelas-v11-vs-inkling-mini.md']
        self.assertIn('HTTP refinement: disabled.', markdown)
        self.assertNotIn('CSP experiment', markdown)

    def test_default_configuration_is_recorded_and_keeps_the_historical_names(self):
        configured = {'name': 'csp-off', 'use_csp': False, 'experiment': None,
                      'label': 'Naming track, CSP off (use_csp=false). Not a source-project result.'}
        outputs = self.run_summary(configured, 'csp-off')
        report = json.loads(outputs['benchmarks/results/v0-athelas-v11-vs-inkling-mini.json'])
        self.assertEqual(report['configuration'], {'name': 'csp-off', 'source': 'cli'})
        self.assertIsNone(report['experiment'])
        self.assertIs(report['sourceProjectResult'], False)
        self.assertNotIn('CSP experiment', outputs['docs/benchmarks/v0-athelas-v11-vs-inkling-mini.md'])

    def test_csp_runs_are_labelled_and_never_overwrite_the_default_reports(self):
        configured = {'name': 'csp-on', 'use_csp': True, 'experiment': 'naming-track-csp', 'label': LABEL}
        outputs = self.run_summary(configured, 'csp-on')
        self.assertEqual(set(outputs), {'benchmarks/results/v0-athelas-v11-vs-inkling-mini-csp-on.json',
                                        'docs/benchmarks/v0-athelas-v11-vs-inkling-mini-csp-on.md'})
        report = json.loads(outputs['benchmarks/results/v0-athelas-v11-vs-inkling-mini-csp-on.json'])
        self.assertEqual(report['experiment'], 'naming-track-csp')
        self.assertIs(report['sourceProjectResult'], False)
        self.assertEqual(report['label'], LABEL)
        self.assertIs(report['request']['use_csp'], True)
        markdown = outputs['docs/benchmarks/v0-athelas-v11-vs-inkling-mini-csp-on.md']
        self.assertIn('naming-track CSP experiment', markdown)
        self.assertIn('not a source-project result', markdown)
        self.assertIn('HTTP refinement: enabled', markdown)
        self.assertNotIn('HTTP refinement: disabled', markdown)

    def test_inconsistent_configuration_is_rejected(self):
        configured = {'name': 'csp-on', 'use_csp': True, 'experiment': 'naming-track-csp', 'label': LABEL}
        with self.assertRaises(AssertionError):
            self.run_summary(configured, 'csp-off')
        with self.assertRaises(AssertionError):  # a run that predates configurations cannot be a CSP run
            self.run_summary(None, 'csp-on')

    def test_comparison_script_defaults_to_csp_off_and_validates_names(self):
        saved = os.environ.pop('SOURCEMEDIC_BENCHMARK_CONFIG', None)
        try:
            self.assertEqual(compare.configuration(), ('csp-off', False))
            os.environ['SOURCEMEDIC_BENCHMARK_CONFIG'] = 'csp-on'
            self.assertEqual(compare.configuration(), ('csp-on', True))
            os.environ['SOURCEMEDIC_BENCHMARK_CONFIG'] = 'csp-maybe'
            with self.assertRaises(SystemExit):
                compare.configuration()
        finally:
            os.environ.pop('SOURCEMEDIC_BENCHMARK_CONFIG', None)
            if saved is not None:
                os.environ['SOURCEMEDIC_BENCHMARK_CONFIG'] = saved


if __name__ == '__main__':
    unittest.main()
