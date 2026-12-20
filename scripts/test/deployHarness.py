"""scripts/deploy.sh を一時ディレクトリで動かすためのテスト用の足場。

成功 SHA の判定（状態ファイル、#347）は git の挙動そのものに依存するので、git は本物を使う。
一時ディレクトリに origin（bare）と本番に見立てた作業ツリーを作り、`git pull origin main` を
実際に走らせる。pnpm・docker・sudo・systemctl・curl はスタブで、呼ばれた引数を CALL_LOG に残す。
本番の機械にも Discord にも触れない。
"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
SECRET_WEBHOOK = 'https://discord.test/api/webhooks/123456/SECRET-TOKEN-must-not-leak'

# deploy.sh は `pnpm --filter "...[<commit>]" ls --json` で再起動するアプリを決める。
# スタブはその応答を git の差分から組み立てる（実際の pnpm で確かめた対応）。
STUB = r'''
import json, os, pathlib, subprocess, sys, time
name = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
failures = set(filter(None, os.environ.get('FAILURE', '').split(',')))
with open(os.environ['CALL_LOG'], 'a') as log:
    log.write(json.dumps([name, *args]) + '\n')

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

if name == 'systemctl':
    if args[:1] == ['is-enabled']:
        # 分離後のユニット（nagi-appview-api-1 など）が入っているかどうか。
        sys.exit(0 if os.environ.get('SPLIT') == '1' else 1)
    if args[:1] == ['restart'] and f'restart-fail:{args[1]}' in failures:
        sys.exit(1)
if name == 'curl':
    if '-K' in args:
        # deploy-notify.sh の Discord への送信。URL は標準入力の設定で受け取る。
        config = sys.stdin.read()
        data = args[args.index('--data-binary') + 1]
        payload = json.loads(pathlib.Path(data[1:]).read_text())
        with open(os.environ['NOTIFY_LOG'], 'a') as out:
            out.write(json.dumps({'config': config, 'payload': payload}) + '\n')
        if 'notify-fail' in failures: sys.exit(22)
        sys.exit(0)
    port = args[-1].split(':')[2].split('/')[0]
    instance = {'3212': 'api-1', '3213': 'api-2'}[port]
    if f'{instance}-down' in failures: sys.exit(7)
    print(json.dumps({'status': 'ok', 'instance': instance}, separators=(',', ':')))
if name == 'pnpm':
    if 'ls' in args:
        if 'pnpm-ls' in failures: sys.exit(1)
        base = next(a for a in args if a.startswith('...['))[4:-1]
        diff = subprocess.run(['git', 'diff', '--name-only', base], capture_output=True, text=True,
                              check=True).stdout
        print(json.dumps(changed_packages(diff)))
    if args == ['build'] and 'build-fail' in failures: sys.exit(1)
    if args == ['build'] and 'build-hang' in failures:
        pathlib.Path(os.environ['HANG_PID_FILE']).write_text(str(os.getpid()))
        time.sleep(300)
    if 'drizzle:push' in args:
        if 'drizzle-fail' in failures: sys.exit(1)
        if 'drizzle-hang' in failures:
            # 確認プロンプトで止まった drizzle-kit の代わり。孫プロセスまで止まることを確かめる。
            child = subprocess.Popen(['sleep', '300'])
            pathlib.Path(os.environ['HANG_PID_FILE']).write_text(str(child.pid))
            time.sleep(300)
    if 'announcement:record' in args and 'announcement-fail' in failures: sys.exit(1)
    if 'lex:publish' in args and 'lexicon-fail' in failures: sys.exit(1)
if name == 'sudo':
    if args[0] == '-n': args = args[1:]
    os.environ['UNDER_SUDO'] = '1'
    os.execvp(args[0], args)
if name == 'docker':
    if args == ['info'] and os.environ.get('NEEDS_SUDO') == '1' and not os.environ.get('UNDER_SUDO'):
        sys.exit(1)
    if 'pull' in failures and args == ['compose', 'pull']: sys.exit(1)
    if 'health' in failures and args[:2] == ['compose', 'up']: sys.exit(1)
'''

GIT_ENV = {
    'GIT_AUTHOR_NAME': 'test', 'GIT_AUTHOR_EMAIL': 'test@example.invalid',
    'GIT_COMMITTER_NAME': 'test', 'GIT_COMMITTER_EMAIL': 'test@example.invalid',
    'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1',
}


class DeploySandbox:
    def __init__(self, directory, env_file=True, node_env='production'):
        self.dir = Path(directory)
        self.origin = self.dir / 'origin.git'
        self.upstream = self.dir / 'upstream'
        self.root = self.dir / 'production'
        self.bin = self.dir / 'bin'
        self.call_log = self.dir / 'calls.jsonl'
        self.notify_log = self.dir / 'notify.jsonl'
        self.hang_pid_file = self.dir / 'hang.pid'
        self.state_file = self.root / '.git/bot-tan-deploy/last-success-sha'

        self.bin.mkdir()
        for name in ('pnpm', 'docker', 'sudo', 'systemctl', 'curl'):
            path = self.bin / name
            path.write_text(f'#!{sys.executable}\n' + STUB)
            path.chmod(0o755)

        self.git('init', '--bare', '-b', 'main', str(self.origin), cwd=self.dir)
        self.git('clone', str(self.origin), str(self.upstream), cwd=self.dir)
        (self.upstream / 'scripts').mkdir()
        (self.upstream / 'searxng').mkdir()
        for script in ('deploy-searxng.sh', 'deploy-notify.sh'):
            shutil.copy(ROOT / 'scripts' / script, self.upstream / 'scripts')
        deploy = (ROOT / 'scripts/deploy.sh').read_text().replace(
            'PROJECT_ROOT="/home/suibari/work/bsky-affirmative-bot"',
            f'PROJECT_ROOT="{self.root}"',
        )
        (self.upstream / 'scripts/deploy.sh').write_text(deploy)
        (self.upstream / '.gitignore').write_text('.env\nsearxng/.env\nsearxng/data/\n')
        (self.upstream / 'README.md').write_text('test\n')
        (self.upstream / 'searxng/compose.yml').write_text('services: {}\n')
        self.git('add', '-A')
        self.git('commit', '-qm', 'initial')
        self.git('push', '-q', 'origin', 'HEAD:main')
        self.initial = self.head()
        self.git('clone', '-q', str(self.origin), str(self.root), cwd=self.dir)
        (self.root / 'searxng/.env').touch()
        if env_file:
            (self.root / '.env').write_text(
                f'NODE_ENV={node_env}\nOPS_DISCORD_WEBHOOK_URL={SECRET_WEBHOOK}\n')
        # 既定では「最初のコミットのデプロイが成功している」状態から始める。
        self.write_state(self.initial)

    def git(self, *args, cwd=None):
        return subprocess.run(['git', *args], cwd=cwd or self.upstream, check=True,
                              capture_output=True, text=True, env={**os.environ, **GIT_ENV}).stdout

    def head(self):
        return self.git('rev-parse', 'HEAD').strip()

    def commit(self, paths, message='change', branch='main'):
        """upstream で paths を変えたコミットを作り、origin の branch（既定は main）へ push する。"""
        for path in filter(None, paths):
            target = self.upstream / path
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open('a') as f:
                f.write(f'\n# {message}\n' if target.suffix == '.sh' else f'{message}\n')
        self.git('add', '-A')
        self.git('commit', '-qm', message)
        self.git('push', '-q', 'origin', f'HEAD:{branch}')
        return self.head()

    def write_state(self, value):
        self.state_file.parent.mkdir(parents=True, exist_ok=True)
        self.state_file.write_text(value if value.endswith('\n') or not value else value + '\n')

    def remove_state(self):
        self.state_file.unlink(missing_ok=True)

    def read_state(self):
        return self.state_file.read_text().strip() if self.state_file.exists() else None

    def env(self, failure='', split=False, needs_sudo=False, extra_env=None):
        env = {k: v for k, v in os.environ.items()
               if k not in ('NODE_ENV', 'OPS_DISCORD_WEBHOOK_URL', 'ALLOW_DEV_OPS_ALERTS')}
        env.update(GIT_ENV)
        env.update({
            'PATH': str(self.bin) + ':' + os.environ['PATH'],
            'CALL_LOG': str(self.call_log), 'NOTIFY_LOG': str(self.notify_log),
            'HANG_PID_FILE': str(self.hang_pid_file), 'FAILURE': failure,
            'NEEDS_SUDO': str(int(needs_sudo)), 'SPLIT': str(int(split)),
            'NAGI_APPVIEW_HEALTH_TRIES': '2',
            **(extra_env or {}),
        })
        return env

    def command(self):
        return ['bash', str(self.root / 'scripts/deploy.sh')]

    def run(self, failure='', split=False, needs_sudo=False, missing_env=False, extra_env=None):
        if missing_env:
            (self.root / 'searxng/.env').unlink(missing_ok=True)
        self.reset_logs()
        env = self.env(failure, split, needs_sudo, extra_env)
        result = subprocess.run(self.command(), env=env, capture_output=True, text=True, timeout=120)
        self.collect()
        return result, self.calls

    def reset_logs(self):
        self.call_log.write_text('')
        self.notify_log.write_text('')
        self.hang_pid_file.unlink(missing_ok=True)

    def collect(self):
        self.calls = [json.loads(line) for line in self.call_log.read_text().splitlines()]
        self.notifications = [json.loads(line) for line in self.notify_log.read_text().splitlines()]

    def restarts(self):
        return [c[2] for c in self.calls if c[:2] == ['systemctl', 'restart']]

    def messages(self):
        return [n['payload']['content'] for n in self.notifications]
