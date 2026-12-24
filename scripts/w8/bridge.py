"""Local pilot only. One disposable Docker sandbox per turn, isolated project mount."""
import json
import os
import re
import selectors
import subprocess
import socketserver
import threading
import time
from pathlib import Path

spool = Path(os.environ['P3_SANDBOX_SPOOL'])
root = Path(os.environ['P1_DATA_DIR']) / 'projects'
requests = spool / 'chat-requests'
responses = spool / 'chat-responses'
requests.mkdir(parents=True)
responses.mkdir()
proc = None
active = None


def send(path, obj):
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(obj))
    tmp.replace(path)


def reply(request=None):
    with selectors.DefaultSelector() as sel:
        sel.register(proc.stdout, selectors.EVENT_READ)
        deadline = time.monotonic() + 35
        while not sel.select(0.1):
            if request and (not request.exists() or request.with_suffix('.cancel').exists()):
                subprocess.run(['docker', 'rm', '-f', os.environ['W8_CONTAINER']],
                               check=True, stdout=subprocess.DEVNULL, timeout=8)
                proc.wait(timeout=6)
                return {'status': 'cancelled'}
            if time.monotonic() >= deadline:
                raise TimeoutError()
        return json.loads(proc.stdout.readline(2 * 1024 * 1024))


def handle(run, op, payload, request):
    global proc, active
    if op in ('close', 'cleanup'):
        if proc and active == run:
            proc.stdin.close()
            proc.wait(timeout=6)
            proc = active = None
        return {'status': 'closed' if op == 'close' else 'cleaned'}
    if op in ('start', 'resume'):
        if proc and active == run:
            return {'status': 'ready'}
        excel = os.environ.get('P5_EXCEL_TEST') == '1'
        temporary = not payload.get('project') and excel
        keys = ('workspace',) if temporary else ('workspace', 'project')
        if proc or payload.get('git') or not all(re.fullmatch('[0-9a-f-]{36}', payload[k]) for k in keys):
            raise ValueError('Unexpected project')
        mount = ['--tmpfs=/work:size=16m,mode=1777']
        if not temporary:
            work = root / payload['workspace'] / payload['project'] / 'files'
            if not work.is_dir() or work.resolve() != work:
                raise ValueError('Invalid mount')
            mount = ['--mount', f'type=bind,src={work},dst=/work']
        # The model sees only a temporary project and the standard tool program.
        args = ['docker', 'run', '--rm', '--pull=never', '-i', '--name', os.environ['W8_CONTAINER'],
                '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
                '--pids-limit=128', '--memory=512m', '--memory-swap=512m', '--cpus=1', '--user=1000:1000',
                '--tmpfs=/tmp:size=128m,nr_inodes=4096,noexec', '--tmpfs=/output:size=16m,mode=1777,noexec',
                *mount]
        if excel:
            args += [os.environ['P3_RUNNER_IMAGE'], '/opt/workbench/launch',
                     '/usr/local/bin/node', '/opt/workbench/chat.mjs']
        else:
            args += ['--mount', f'type=bind,src={Path.cwd()}/sandbox/delivery-check.mjs,dst=/delivery-check.mjs,readonly',
                     '--mount', f'type=bind,src={Path.cwd()}/sandbox/chat.mjs,dst=/chat.mjs,readonly',
                     os.environ.get('P3_RUNNER_IMAGE', 'agent-workbench-sandbox:p3'), 'node', '/chat.mjs']
        proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        active = run
        return reply()
    if run != active or op not in ('fingerprint', 'inspect', 'read', 'write', 'edit', 'bash', 'export', 'import'):
        raise ValueError('Unsupported operation')
    if op == 'bash' and os.environ.get('P5_TEST_BASH_MS'):
        payload['timeoutMs'] = int(os.environ['P5_TEST_BASH_MS'])
    proc.stdin.write((json.dumps(dict(payload, operation=op)) + '\n').encode())
    proc.stdin.flush()
    return reply(request)


# Docker Desktop cannot bind a Unix socket across the VM boundary. Forward
# the same length-prefixed request to the real isolated parser over docker exec.
class ParserProxy(socketserver.StreamRequestHandler):
    def handle(self):
        header = self.rfile.readline(40)
        size = int(header.split()[1])
        if not 0 < size <= 1048576:
            return
        script = """
import socket, sys
with socket.socket(socket.AF_UNIX) as s:
    s.connect('/run/parser/parse.sock')
    s.sendall(sys.stdin.buffer.read())
    sys.stdout.buffer.write(s.makefile('rb').read())
"""
        result = subprocess.run(['docker', 'exec', '-i', os.environ['P5_PARSER_CONTAINER'],
                                 'python', '-I', '-c', script], input=header + self.rfile.read(size),
                                stdout=subprocess.PIPE, timeout=65, check=True)
        self.wfile.write(result.stdout)


if os.environ.get('P5_PARSER_CONTAINER'):
    proxy = socketserver.UnixStreamServer(os.environ['W7_PARSER_SOCKET'], ParserProxy)
    threading.Thread(target=proxy.serve_forever, daemon=True).start()

seen = set()
while True:
    send(spool / 'ready.json', dict(chatProtocol=7, protocol=3, at=int(time.time()*1000)))
    for f in requests.glob('*.json'):
        if f.name in seen:
            continue
        seen.add(f.name)
        x = json.loads(f.read_text())
        if x['protocol'] != 7 or x['expiresAt'] <= time.time()*1000:
            raise ValueError('Invalid request')
        result = handle(f.name.split('.')[0], x['operation'], x.get('payload'), f)
        print(x['operation'], result['status'], result.get('exitCode', ''), flush=True)
        if f.exists():
            send(responses / f.name, result)
    time.sleep(.04)
