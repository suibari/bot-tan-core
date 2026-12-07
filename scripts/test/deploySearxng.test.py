import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]

# deploy.sh は `pnpm --filter "...[<commit>]" ls --json` で再起動するアプリを決める。
# スタブはその応答を差分から組み立てる（実際の pnpm で確かめた対応）。
APP_PACKAGES = {
    'apps/bsky_bot_server/': 'bsky-bot-server',
    'apps/nagi_bot_server/': 'nagi-bot-server',
    'apps/biorhythm_server/': 'biorhythm-server',
    'apps/labeler_server/': 'labeler-server',
    'apps/discord_bot/': '@bsky-affirmative-bot/discord-bot',
    'apps/nagi_appview/': 'nagi-appview',
    'apps/fedi_bot_server/': 'fedi-bot-server',
}


def changed_packages(diff):
    """pnpm の `...[<commit>]` と同じく、変更のあったワークスペースとその依存元を返す。"""
    names = []
    for path in filter(None, diff.splitlines()):
        if '/test/' in path or '/scripts/' in path or path.endswith('.md'):
            continue  # deploy.sh が --changed-files-ignore-pattern で外すもの
        if path.startswith('packages/'):
            # 共有パッケージはアプリすべてから使われている（bot_brain で確認済み）。
            names += list(APP_PACKAGES.values())
        names += [name for prefix, name in APP_PACKAGES.items() if path.startswith(prefix)]
    return [{'name': name} for name in dict.fromkeys(names)]


class DeployTests(unittest.TestCase):
    def run_deploy(self, diff="", failure="", missing_env=False, needs_sudo=False, split=False):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "scripts").mkdir()
            (root / "searxng").mkdir()
            (root / "bin").mkdir()
            if not missing_env:
                (root / "searxng/.env").touch()
            shutil.copy(ROOT / "scripts/deploy-searxng.sh", root / "scripts")
            script = (ROOT / "scripts/deploy.sh").read_text().replace(
                'PROJECT_ROOT="/home/suibari/work/bsky-affirmative-bot"',
                f'PROJECT_ROOT="{root}"',
            )
            (root / "scripts/deploy.sh").write_text(script)
            stub = '''
import json, os, pathlib, sys
name = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
with open(os.environ['CALL_LOG'], 'a') as log:
    log.write(json.dumps([name, *args]) + '\\n')
if name == 'git':
    if args[:1] == ['rev-parse']: print('test-head')
    if args[:1] == ['diff']: print(os.environ['TEST_DIFF'])
if name == 'systemctl' and args[:1] == ['is-enabled']:
    # 分離後のユニット（nagi-appview-api-1 など）が入っているかどうか。
    sys.exit(0 if os.environ.get('SPLIT') == '1' else 1)
if name == 'curl':
    port = args[-1].split(':')[2].split('/')[0]
    instance = {'3212': 'api-1', '3213': 'api-2'}[port]
    if os.environ.get('FAILURE') == f'{instance}-down': sys.exit(7)
    print(json.dumps({'status': 'ok', 'instance': instance}, separators=(',', ':')))
if name == 'pnpm' and 'ls' in args:
    if os.environ.get('FAILURE') == 'pnpm-ls': sys.exit(1)
    print(os.environ['TEST_PNPM_LS'])
if name == 'sudo':
    if args[0] == '-n': args = args[1:]
    os.environ['UNDER_SUDO'] = '1'
    os.execvp(args[0], args)
if name == 'docker':
    if args == ['info'] and os.environ.get('NEEDS_SUDO') == '1' and not os.environ.get('UNDER_SUDO'):
        sys.exit(1)
    failure = os.environ.get('FAILURE')
    if failure == 'pull' and args == ['compose', 'pull']: sys.exit(1)
    if failure == 'health' and args[:2] == ['compose', 'up']: sys.exit(1)
'''
            for name in ('git', 'pnpm', 'docker', 'sudo', 'systemctl', 'curl'):
                path = root / 'bin' / name
                path.write_text(f'#!{sys.executable}\n' + stub)
                path.chmod(0o755)
            log = root / 'calls.jsonl'
            env = {**os.environ, 'PATH': str(root / 'bin') + ':' + os.environ['PATH'],
                   'CALL_LOG': str(log), 'TEST_DIFF': diff, 'FAILURE': failure,
                   'TEST_PNPM_LS': json.dumps(changed_packages(diff)),
                   'NEEDS_SUDO': str(int(needs_sudo)), 'SPLIT': str(int(split)),
                   'NAGI_APPVIEW_HEALTH_TRIES': '2'}
            result = subprocess.run(['bash', str(root / 'scripts/deploy.sh')],
                                    env=env, capture_output=True, text=True)
            calls = [json.loads(line) for line in log.read_text().splitlines()]
            return result, calls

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
