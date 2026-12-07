import importlib.util
import io
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timezone
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    'diff_review_state', Path(__file__).resolve().parents[1] / 'scripts/diff_review_state.py')
state = importlib.util.module_from_spec(spec)
spec.loader.exec_module(state)
A, B, C = 'a' * 40, 'b' * 40, 'c' * 40
NOW = datetime(2026, 12, 6, 12, tzinfo=timezone.utc)


def review(head, mode='full', last=2, login='owner', at='2026-12-01T00:00:00Z', ident=1):
    return {'id': ident, 'user': {'login': login}, 'submitted_at': at,
            'body': f'Agent: diff-review\n\n{state.marker(head, mode, last)}'}


class MarkerTests(unittest.TestCase):
    def test_round_trip(self):
        priors = state.prior_reviews([review(A, 'delta', 7)], 'owner')
        self.assertEqual([(p['head'], p['mode'], p['last']) for p in priors], [(A, 'delta', 7)])

    def test_rejects_invalid_fields(self):
        for head, mode, last in [('abc', 'full', 1), (A.upper(), 'full', 1), (A, 'skip', 1), (A, 'full', -1)]:
            with self.assertRaises(ValueError):
                state.marker(head, mode, last)

    def test_cli_marker_error_exit(self):
        err = io.StringIO()
        with redirect_stderr(err):
            self.assertEqual(state.main(['marker', '--head', 'x', '--mode', 'full', '--last', '1']), 1)
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(state.main(['marker', '--head', A, '--mode', 'full', '--last', '3']), 0)
        self.assertIn(f'head={A}', out.getvalue())

    def test_untrusted_and_malformed_markers_ignored(self):
        items = [review(A, login='someone-else'),
                 {'id': 2, 'user': {'login': 'owner'}, 'body': '<!-- diff-review:v1 head=short mode=full last=DR1 -->'},
                 {'id': 3, 'user': None, 'body': state.marker(A, 'full', 1)},
                 {'id': 4, 'user': {'login': 'owner'}, 'body': None}]
        self.assertEqual(state.prior_reviews(items, 'owner'), [])

    def test_orders_by_time(self):
        items = [review(B, at='2026-12-03T00:00:00Z', ident=2), review(A, at='2026-12-01T00:00:00Z', ident=1)]
        self.assertEqual([p['head'] for p in state.prior_reviews(items, 'owner')], [A, B])


class DecideTests(unittest.TestCase):
    def priors(self, *heads):
        return [{'id': i, 'at': f'2026-12-0{i + 1}', 'head': h, 'mode': 'full', 'last': i + 1}
                for i, h in enumerate(heads)]

    def test_first_review_is_full(self):
        self.assertEqual(state.decide(A, [], lambda *_: self.fail('no compare needed')),
                         {'mode': 'full', 'since': None, 'next_finding': 1})

    def test_unchanged_head_is_skipped(self):
        result = state.decide(B, self.priors(A, B), lambda *_: self.fail('no compare needed'))
        self.assertEqual((result['mode'], result['next_finding']), ('skip', 3))

    def test_new_commits_on_top_are_delta(self):
        calls = []
        result = state.decide(C, self.priors(A, B), lambda old, new: calls.append((old, new)) or 'ahead')
        self.assertEqual(calls, [(B, C)])
        self.assertEqual(result, {'mode': 'delta', 'since': B, 'next_finding': 3})

    def test_rewritten_history_is_rereview(self):
        for status in ['diverged', 'behind', 'identical']:
            self.assertEqual(state.decide(C, self.priors(B), lambda *_: status)['mode'], 'rereview')

    def test_compare_failure_is_rereview_not_skip(self):
        def boom(*_):
            raise RuntimeError('404 commit not found')
        self.assertEqual(state.decide(C, self.priors(B), boom)['mode'], 'rereview')

    def test_numbering_continues_from_highest(self):
        priors = self.priors(A, B)
        priors[0]['last'] = 9
        self.assertEqual(state.decide(C, priors, lambda *_: 'ahead')['next_finding'], 10)


class CandidateTests(unittest.TestCase):
    def test_open_and_recent_merged_only(self):
        pulls = [{'number': 1, 'state': 'open', 'merged_at': None},
                 {'number': 2, 'state': 'closed', 'merged_at': '2026-12-05T00:00:00Z'},
                 {'number': 3, 'state': 'closed', 'merged_at': '2026-11-01T00:00:00Z'},
                 {'number': 4, 'state': 'closed', 'merged_at': None}]
        self.assertEqual([p['number'] for p in state.candidates(pulls, NOW, 72)], [2, 1])
        self.assertEqual([p['number'] for p in state.candidates(pulls, NOW, 1)], [1])


if __name__ == '__main__':
    unittest.main()
