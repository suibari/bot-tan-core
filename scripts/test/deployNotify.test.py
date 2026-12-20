"""scripts/deploy.sh の fail-fast・成功 SHA・Discord 通知（#347）。

一時ディレクトリの git リポジトリと、pnpm・docker・systemctl・curl のスタブで動かす。
本番の機械にも Discord にも触れない。
"""

import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from deployHarness import ROOT, SECRET_WEBHOOK, DeploySandbox  # noqa: E402

ALL_SERVICES = ['biorhythm-server.service', 'bsky-bot.service', 'nagi-bot.service',
                'labeler-server.service', 'discord-bot.service', 'nagi-appview.service',
                'fedi-bot.service']
SCHEMA = 'packages/database/src/schema.ts'
FAST_TIMEOUT = {'DRIZZLE_PUSH_TIMEOUT_SEC': '1'}


def pid_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # 親に回収されていないゾンビは止まっている。
    stat = Path(f'/proc/{pid}/stat')
    return not (stat.exists() and stat.read_text().split(') ')[1].startswith('Z'))


class DeployTestCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.sandbox = DeploySandbox(directory.name)

    def assert_no_secret(self, result):
        sandbox = self.sandbox
        self.assertNotIn('SECRET-TOKEN', result.stdout + result.stderr)
        self.assertNotIn('SECRET-TOKEN', sandbox.call_log.read_text())
        for message in sandbox.messages():
            self.assertNotIn('SECRET-TOKEN', message)

    def only_message(self):
        messages = self.sandbox.messages()
        self.assertEqual(len(messages), 1, messages)
        return messages[0]


class DrizzlePushTimeoutTests(DeployTestCase):
    def test_hanging_push_is_killed_with_its_children_and_reported(self):
        sandbox = self.sandbox
        sandbox.commit([SCHEMA, 'apps/nagi_bot_server/src/index.ts'])
        started = time.monotonic()
        result, calls = sandbox.run(failure='drizzle-hang', extra_env=FAST_TIMEOUT)
        self.assertLess(time.monotonic() - started, 30)
        self.assertNotEqual(result.returncode, 0)
        # 確認プロンプトで止まった drizzle-kit の代わり（孫プロセス）も止まっている。
        child = int(sandbox.hang_pid_file.read_text())
        for _ in range(50):
            if not pid_alive(child):
                break
            time.sleep(0.1)
        self.assertFalse(pid_alive(child))
        # 再起動の前で止める。成功 SHA も進めない。
        self.assertEqual(sandbox.restarts(), [])
        self.assertEqual(sandbox.read_state(), sandbox.initial)
        self.assertNotIn('Deployment completed', result.stdout)
        message = self.only_message()
        self.assertIn('タイムアウト', message)
        self.assertIn('`drizzle-push`', message)
        self.assertIn('pnpm --filter ./packages/database drizzle:push', message)  # 復旧手順
        self.assertIn('収束', message)
        self.assertIn('再起動: なし', message)
        self.assert_no_secret(result)

    def test_push_runs_without_stdin(self):
        sandbox = self.sandbox
        sandbox.commit([SCHEMA])
        script = (sandbox.root / 'scripts/deploy.sh').read_text()
        self.assertIn('exec </dev/null', script)
        result, calls = sandbox.run()
        self.assertEqual(result.returncode, 0, result.stderr)
        # --force（自動承認）は付けない（オーナー決定）。
        pushes = [c for c in calls if 'drizzle:push' in c]
        self.assertEqual(pushes, [['pnpm', '--filter', './packages/database', 'drizzle:push']])

    def test_push_failure_is_reported_with_stage(self):
        sandbox = self.sandbox
        sandbox.commit([SCHEMA])
        result, _ = sandbox.run(failure='drizzle-fail')
        self.assertNotEqual(result.returncode, 0)
        message = self.only_message()
        self.assertIn('デプロイ失敗', message)
        self.assertIn('`drizzle-push`', message)
        self.assertEqual(sandbox.read_state(), sandbox.initial)


class LastSuccessShaTests(DeployTestCase):
    def test_rerun_after_timeout_pushes_and_restarts_again(self):
        # 以前は pull の前後で差分を見ていたので、2回目は差分ゼロで何もせず「完了」と出ていた。
        sandbox = self.sandbox
        head = sandbox.commit([SCHEMA, 'apps/nagi_bot_server/src/index.ts'])
        sandbox.run(failure='drizzle-hang', extra_env=FAST_TIMEOUT)
        result, calls = sandbox.run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(['pnpm', '--filter', './packages/database', 'drizzle:push'], calls)
        self.assertIn('nagi-bot.service', sandbox.restarts())
        self.assertIn(['pnpm', '--filter', f'...[{sandbox.initial}]', '--changed-files-ignore-pattern',
                       '**/test/**', '--changed-files-ignore-pattern', '**/scripts/**',
                       '--changed-files-ignore-pattern', '**/*.md', 'ls', '--depth', '-1', '--json'],
                      calls)
        self.assertEqual(sandbox.read_state(), head)
        self.assertIn('デプロイ完了', self.only_message())

    def test_rerun_after_build_failure_restarts_again(self):
        sandbox = self.sandbox
        sandbox.commit(['apps/fedi_bot_server/src/index.ts'])
        result, _ = sandbox.run(failure='build-fail')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('`pnpm-build`', self.only_message())
        result, _ = sandbox.run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sandbox.restarts(), ['fedi-bot.service'])

    def test_failures_across_several_merges_are_all_picked_up(self):
        sandbox = self.sandbox
        sandbox.commit(['apps/fedi_bot_server/src/index.ts'], 'first')
        sandbox.run(failure='build-fail')
        head = sandbox.commit(['apps/labeler_server/src/index.ts'], 'second')
        result, _ = sandbox.run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sorted(sandbox.restarts()), ['fedi-bot.service', 'labeler-server.service'])
        self.assertEqual(sandbox.read_state(), head)

    def test_success_records_head(self):
        sandbox = self.sandbox
        head = sandbox.commit(['README.md'])
        result, _ = sandbox.run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sandbox.read_state(), head)
        self.assertEqual(sandbox.restarts(), [])

    def assert_full_deploy(self, result, calls):
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sorted(self.sandbox.restarts()), sorted(ALL_SERVICES))
        self.assertIn(['pnpm', '--filter', './packages/database', 'drizzle:push'], calls)
        self.assertIn(['pnpm', '--filter', './packages/nagi-lexicon', 'lex:publish'], calls)
        up = next(c for c in calls if c[:3] == ['docker', 'compose', 'up'])
        self.assertIn('--force-recreate', up)
        self.assertEqual(self.sandbox.read_state(), self.sandbox.head())
        message = self.only_message()
        self.assertIn('全体を反映', message)
        return message

    def test_missing_state_file_deploys_everything(self):
        self.sandbox.remove_state()
        self.sandbox.commit(['README.md'])
        result, calls = self.sandbox.run()
        self.assertIn('状態ファイルが無い', self.assert_full_deploy(result, calls))

    def test_missing_state_without_new_commits_still_deploys_everything(self):
        # 初回は「新しいコミットなし」とはみなさない（以前の失敗を取りこぼさない）。
        self.sandbox.remove_state()
        result, calls = self.sandbox.run()
        self.assert_full_deploy(result, calls)

    def test_broken_state_file_deploys_everything(self):
        for content in ('', 'not-a-sha', 'abc123', '<<<<<<< HEAD'):
            with self.subTest(content=content):
                self.sandbox.write_state(content)
                result, calls = self.sandbox.run()
                self.assertIn('状態ファイルが壊れている', self.assert_full_deploy(result, calls))

    def test_unknown_sha_deploys_everything(self):
        self.sandbox.write_state('0123456789abcdef0123456789abcdef01234567')
        result, calls = self.sandbox.run()
        self.assertIn('リポジトリに無い', self.assert_full_deploy(result, calls))

    def test_sha_outside_main_history_deploys_everything(self):
        sandbox = self.sandbox
        sandbox.git('checkout', '-qb', 'side')
        side = sandbox.commit(['apps/fedi_bot_server/src/index.ts'], 'side', branch='side')
        sandbox.git('checkout', '-q', 'main')
        sandbox.git('fetch', '-q', 'origin', cwd=sandbox.root)
        sandbox.write_state(side)
        result, calls = sandbox.run()
        self.assertIn('祖先ではない', self.assert_full_deploy(result, calls))


class NotificationTests(DeployTestCase):
    def test_success_reports_range_services_and_duration(self):
        sandbox = self.sandbox
        head = sandbox.commit(['apps/nagi_appview/src/index.ts', SCHEMA])
        result, _ = sandbox.run(split=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        message = self.only_message()
        self.assertIn('✅ **デプロイ完了**', message)
        self.assertIn(f'`{sandbox.initial[:7]}` → `{head[:7]}`', message)
        self.assertIn('nagi-appview-indexer, nagi-appview-api-1, nagi-appview-api-2', message)
        self.assertRegex(message, r'所要時間: \d+秒')
        self.assertIn('DB push: 実施', message)
        self.assert_no_secret(result)
        # 送信先は curl の設定（標準入力）でだけ渡り、引数には載らない。
        self.assertIn(SECRET_WEBHOOK, sandbox.notifications[0]['config'])

    def test_no_new_commits_is_not_notified(self):
        result, _ = self.sandbox.run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.sandbox.notifications, [])
        self.assertIn('not notified', result.stdout)
        self.assertEqual(self.sandbox.read_state(), self.sandbox.initial)

    def test_second_run_after_success_is_not_notified(self):
        sandbox = self.sandbox
        sandbox.commit(['apps/fedi_bot_server/src/index.ts'])
        sandbox.run()
        self.assertEqual(len(sandbox.notifications), 1)
        result, _ = sandbox.run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sandbox.notifications, [])
        self.assertEqual(sandbox.restarts(), [])

    def test_failed_notification_does_not_change_result(self):
        sandbox = self.sandbox
        head = sandbox.commit(['apps/fedi_bot_server/src/index.ts'])
        result, _ = sandbox.run(failure='notify-fail')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('Deployment completed', result.stdout)
        self.assertIn('通知に失敗', result.stderr)
        self.assertEqual(sandbox.read_state(), head)
        self.assert_no_secret(result)

    def test_failed_notification_keeps_failure_exit_code(self):
        sandbox = self.sandbox
        sandbox.commit(['apps/fedi_bot_server/src/index.ts'])
        result, _ = sandbox.run(failure='build-fail,notify-fail')
        self.assertEqual(result.returncode, 1)

    def test_missing_webhook_or_non_production_sends_nothing(self):
        sandbox = self.sandbox
        for env_text in ('NODE_ENV=production\n', f'NODE_ENV=development\nOPS_DISCORD_WEBHOOK_URL={SECRET_WEBHOOK}\n',
                         None):
            with self.subTest(env_text=env_text):
                env_file = sandbox.root / '.env'
                if env_text is None:
                    env_file.unlink(missing_ok=True)
                else:
                    env_file.write_text(env_text)
                head = sandbox.commit(['apps/fedi_bot_server/src/index.ts'], str(env_text))
                result, calls = sandbox.run()
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(sandbox.notifications, [])
                self.assertFalse(any(c[0] == 'curl' for c in calls))
                self.assertEqual(sandbox.read_state(), head)
                self.assert_no_secret(result)

    def test_env_file_values_follow_dotenv_rules(self):
        sandbox = self.sandbox
        (sandbox.root / '.env').write_text(
            'NODE_ENV=development\n'
            '# OPS_DISCORD_WEBHOOK_URL=https://commented.out/\n'
            f'export OPS_DISCORD_WEBHOOK_URL="{SECRET_WEBHOOK}"  # 運用アラート\n'
            "NODE_ENV='production'\n")
        sandbox.commit(['apps/fedi_bot_server/src/index.ts'])
        result, _ = sandbox.run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(sandbox.notifications), 1)
        self.assertIn(f'url = "{SECRET_WEBHOOK}"', sandbox.notifications[0]['config'])

    def test_process_env_wins_over_env_file(self):
        # dotenv と同じく、すでにある環境変数は .env で上書きしない。
        sandbox = self.sandbox
        sandbox.commit(['apps/fedi_bot_server/src/index.ts'])
        sandbox.run(extra_env={'NODE_ENV': 'development'})
        self.assertEqual(sandbox.notifications, [])

    def test_restart_failure_reports_stage_and_what_was_restarted(self):
        sandbox = self.sandbox
        sandbox.commit(['packages/bot_brain/src/index.ts'])
        result, _ = sandbox.run(failure='restart-fail:nagi-bot.service')
        self.assertNotEqual(result.returncode, 0)
        message = self.only_message()
        self.assertIn('`restart:nagi-bot.service`', message)
        self.assertIn('再起動: biorhythm-server, bsky-bot', message)
        self.assertEqual(sandbox.read_state(), sandbox.initial)

    def test_term_from_caller_timeout_reports_the_stage(self):
        sandbox = self.sandbox
        sandbox.commit(['apps/fedi_bot_server/src/index.ts'])
        sandbox.reset_logs()
        process = subprocess.Popen(sandbox.command(), env=sandbox.env('build-hang'),
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                   start_new_session=True)
        for _ in range(200):
            if sandbox.hang_pid_file.exists():
                break
            time.sleep(0.05)
        os.killpg(process.pid, signal.SIGTERM)  # 呼び出し側の全体タイムアウトがプロセスグループを止める場合
        process.communicate(timeout=30)
        sandbox.collect()
        self.assertEqual(process.returncode, 143)
        message = self.only_message()
        self.assertIn('タイムアウト', message)
        self.assertIn('`pnpm-build`', message)
        self.assertEqual(sandbox.read_state(), sandbox.initial)


class PartialFailureTests(DeployTestCase):
    def test_searxng_image_failure_is_partial_and_advances(self):
        # イメージの確認は差分に関係なく毎回走るので、成功 SHA を進めても次で拾い直せる。
        sandbox = self.sandbox
        head = sandbox.commit(['apps/fedi_bot_server/src/index.ts'])
        result, _ = sandbox.run(failure='pull')
        self.assertEqual(result.returncode, 1)
        message = self.only_message()
        self.assertIn('デプロイ一部失敗', message)
        self.assertIn('検索 gateway', message)
        self.assertNotIn('Nagi AppView', message)
        self.assertIn('fedi-bot', message)
        self.assertEqual(sandbox.read_state(), head)

    def test_searxng_failure_with_bind_mount_change_does_not_advance(self):
        sandbox = self.sandbox
        sandbox.commit(['searxng/settings.yml'])
        result, _ = sandbox.run(failure='health')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(sandbox.read_state(), sandbox.initial)
        result, calls = sandbox.run()
        self.assertEqual(result.returncode, 0, result.stderr)
        up = next(c for c in calls if c[:3] == ['docker', 'compose', 'up'])
        self.assertIn('--force-recreate', up)

    def test_appview_failure_is_partial_and_does_not_advance(self):
        sandbox = self.sandbox
        head = sandbox.commit(['apps/nagi_appview/src/index.ts'])
        result, _ = sandbox.run(split=True, failure='api-1-down')
        self.assertEqual(result.returncode, 1)
        message = self.only_message()
        self.assertIn('デプロイ一部失敗', message)
        self.assertIn('Nagi AppView', message)
        self.assertNotIn('検索 gateway', message)
        self.assertIn('進めていない', message)
        self.assertEqual(sandbox.read_state(), sandbox.initial)
        result, _ = sandbox.run(split=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(sandbox.restarts(), ['nagi-appview-indexer.service',
                                              'nagi-appview-api-1.service',
                                              'nagi-appview-api-2.service'])
        self.assertEqual(sandbox.read_state(), head)

    def test_announcement_failure_is_partial_and_advances(self):
        sandbox = self.sandbox
        head = sandbox.commit(['apps/fedi_bot_server/src/index.ts'])
        result, _ = sandbox.run(failure='announcement-fail')
        self.assertEqual(result.returncode, 1)
        message = self.only_message()
        self.assertIn('お知らせのレコード', message)
        self.assertIn('進めた', message)
        self.assertEqual(sandbox.read_state(), head)

    def test_lexicon_failure_is_partial_and_does_not_advance(self):
        sandbox = self.sandbox
        sandbox.commit(['packages/nagi-lexicon/lexicons/com/suibari/nagi/x.json'])
        result, _ = sandbox.run(failure='lexicon-fail')
        self.assertEqual(result.returncode, 1)
        self.assertIn('Lexicon', self.only_message())
        self.assertEqual(sandbox.read_state(), sandbox.initial)
        result, calls = sandbox.run()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(['pnpm', '--filter', './packages/nagi-lexicon', 'lex:publish'], calls)

    def test_several_partial_failures_are_listed_together(self):
        sandbox = self.sandbox
        sandbox.commit(['apps/nagi_appview/src/index.ts'])
        result, _ = sandbox.run(split=True, failure='api-1-down,pull,announcement-fail')
        self.assertEqual(result.returncode, 1)
        message = self.only_message()
        for text in ('検索 gateway', 'Nagi AppView', 'お知らせのレコード'):
            self.assertIn(text, message)


class NotifyScriptTests(unittest.TestCase):
    def print_message(self, *args):
        return subprocess.run(['bash', str(ROOT / 'scripts/deploy-notify.sh'), '--print', *args],
                              capture_output=True, text=True, check=True).stdout

    def test_kinds_are_distinguishable(self):
        a, b = 'a' * 40, 'b' * 40
        success = self.print_message('--kind', 'success', '--from', a, '--to', b, '--duration', '125')
        self.assertIn('デプロイ完了', success)
        self.assertIn('2分05秒', success)
        self.assertIn('再起動: なし', success)
        failure = self.print_message('--kind', 'failure', '--stage', 'pnpm-install', '--from', a, '--to', b)
        self.assertIn('デプロイ失敗', failure)
        self.assertIn('`pnpm-install`', failure)
        timeout = self.print_message('--kind', 'timeout', '--stage', 'drizzle-push')
        self.assertIn('タイムアウト', timeout)
        partial = self.print_message('--kind', 'partial', '--failed', 'searxng announcement')
        self.assertIn('一部失敗', partial)
        self.assertNotIn('デプロイ失敗', partial)

    def test_unknown_arguments_never_fail(self):
        result = subprocess.run(['bash', str(ROOT / 'scripts/deploy-notify.sh'), '--bogus'],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0)


if __name__ == '__main__':
    unittest.main()
