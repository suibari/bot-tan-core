from pathlib import Path
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from deployHarness import DeploySandbox  # noqa: E402


class DeployTests(unittest.TestCase):
    def run_deploy(self, diff="", failure="", missing_env=False, needs_sudo=False, split=False):
        """diff のファイルを変えたコミットを main に積み、前回の成功 SHA からデプロイする。"""
        with tempfile.TemporaryDirectory() as directory:
            sandbox = DeploySandbox(directory)
            if diff:
                sandbox.commit(diff.splitlines())
            return sandbox.run(failure=failure, missing_env=missing_env,
                               needs_sudo=needs_sudo, split=split)

    def test_no_git_diff_still_pulls_and_reconciles_without_forced_restart(self):
        result, calls = self.run_deploy()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(['docker', 'compose', 'pull'], calls)
        up = next(c for c in calls if c[:3] == ['docker', 'compose', 'up'])
        self.assertNotIn('--force-recreate', up)
        self.assertIn('--wait', up)
        self.assertIn('never', up)  # The completed pull determines the image.
        self.assertLess(calls.index(['docker', 'compose', 'pull']), calls.index(up))

    def test_bind_mount_change_forces_recreation(self):
        for diff in ('searxng/settings.yml', 'searxng/gateway.py', 'scripts/deploy-searxng.sh'):
            with self.subTest(diff=diff):
                result, calls = self.run_deploy(diff=diff)
                self.assertEqual(result.returncode, 0, result.stderr)
                up = next(c for c in calls if c[:3] == ['docker', 'compose', 'up'])
                self.assertIn('--force-recreate', up)

    def test_pull_failure_keeps_running_container_but_updates_other_apps_and_fails_deploy(self):
        result, calls = self.run_deploy(diff='apps/nagi_bot_server/src/index.ts', failure='pull')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(c[:3] == ['docker', 'compose', 'up'] for c in calls))
        self.assertIn(['systemctl', 'restart', 'nagi-bot.service'], calls)
        self.assertNotIn('Deployment completed', result.stdout)

    def test_unhealthy_update_is_not_reported_as_success(self):
        result, _ = self.run_deploy(failure='health')
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('Deployment completed', result.stdout)

    def test_missing_env_is_not_silently_skipped(self):
        result, calls = self.run_deploy(missing_env=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn(['docker', 'compose', 'pull'], calls)

    def test_production_user_can_use_noninteractive_sudo(self):
        result, calls = self.run_deploy(needs_sudo=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(['sudo', '-n', 'docker', 'compose', 'pull'], calls)

    def test_fedi_change_restarts_fedi_bot(self):
        for diff in ('apps/fedi_bot_server/src/index.ts', 'packages/bot_brain/src/index.ts'):
            with self.subTest(diff=diff):
                result, calls = self.run_deploy(diff=diff)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(['systemctl', 'restart', 'fedi-bot.service'], calls)

    def test_other_app_change_does_not_restart_fedi_bot(self):
        result, calls = self.run_deploy(diff='apps/nagi_bot_server/src/index.ts')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(['systemctl', 'restart', 'fedi-bot.service'], calls)

    def test_test_docs_and_scripts_only_change_restarts_nothing(self):
        # #274: 再起動のたびに AppView の API が止まるので、動くコードが変わらない変更では止めない。
        diff = '\n'.join((
            'apps/nagi_appview/test/shutdown.test.ts',
            'apps/nagi_appview/scripts/backfill.ts',
            'AGENTS.md',
        ))
        result, calls = self.run_deploy(diff=diff)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(any(c[:2] == ['systemctl', 'restart'] for c in calls))

    def test_appview_change_restarts_only_appview(self):
        result, calls = self.run_deploy(diff='apps/nagi_appview/src/index.ts')
        self.assertEqual(result.returncode, 0, result.stderr)
        restarts = [c[2] for c in calls if c[:2] == ['systemctl', 'restart']]
        self.assertEqual(restarts, ['nagi-appview.service'])

    def test_change_detection_failure_restarts_everything(self):
        result, calls = self.run_deploy(diff='apps/nagi_bot_server/src/index.ts', failure='pnpm-ls')
        self.assertEqual(result.returncode, 0, result.stderr)
        for service in ('bsky-bot.service', 'nagi-bot.service', 'fedi-bot.service',
                        'nagi-appview.service'):
            self.assertIn(['systemctl', 'restart', service], calls)

    def test_split_appview_restarts_indexer_then_apis_one_by_one(self):
        result, calls = self.run_deploy(diff='apps/nagi_appview/src/index.ts', split=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        restarts = [c[2] for c in calls if c[:2] == ['systemctl', 'restart']]
        self.assertEqual(restarts, ['nagi-appview-indexer.service',
                                    'nagi-appview-api-1.service',
                                    'nagi-appview-api-2.service'])
        # api-2 は api-1 の応答を確かめてから再起動する。
        api1_health = next(i for i, c in enumerate(calls) if c[0] == 'curl' and ':3212/' in c[-1])
        api2_restart = calls.index(['systemctl', 'restart', 'nagi-appview-api-2.service'])
        self.assertLess(api1_health, api2_restart)

    def test_split_appview_keeps_api_2_running_when_api_1_does_not_come_back(self):
        result, calls = self.run_deploy(diff='apps/nagi_appview/src/index.ts', split=True,
                                        failure='api-1-down')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(['systemctl', 'restart', 'nagi-appview-api-1.service'], calls)
        self.assertNotIn(['systemctl', 'restart', 'nagi-appview-api-2.service'], calls)
        self.assertNotIn('Deployment completed', result.stdout)


if __name__ == '__main__':
    unittest.main()
