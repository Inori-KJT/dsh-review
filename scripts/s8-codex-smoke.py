"""Run the installed client through a real, isolated Codex MCP connection."""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


async def verify(binary, work):
    fixture = await asyncio.create_subprocess_exec(
        'node', 'tests/fixtures/s8-service.mjs', cwd=ROOT,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
    codex = None
    try:
        target = json.loads(await fixture.stdout.readline())
        env = {k: os.environ[k] for k in ('PATH', 'HOME') if k in os.environ}
        env.update(CODEX_HOME=str(work), DSH_REVIEW_URL=target['origin'],
                   DSH_REVIEW_START_TOKEN='fixture-start', DSH_REVIEW_FINDINGS_TOKEN='fixture-reader')
        (work / 'config.toml').write_text(
            '[mcp_servers.review]\ncommand = ' + json.dumps(str(binary)) +
            '\nargs = ["mcp"]\nenv_vars = ["DSH_REVIEW_URL", "DSH_REVIEW_START_TOKEN", "DSH_REVIEW_FINDINGS_TOKEN"]\n')
        codex = await asyncio.create_subprocess_exec(
            'codex', 'app-server', '--stdio', cwd=work, env=env,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, limit=2**22)
        sequence = 0

        async def rpc(method, params):
            nonlocal sequence
            sequence += 1
            codex.stdin.write((json.dumps(dict(id=sequence, method=method, params=params)) + '\n').encode())
            await codex.stdin.drain()
            while line := await asyncio.wait_for(codex.stdout.readline(), 30):
                message = json.loads(line)
                if message.get('id') == sequence and 'method' not in message:
                    if 'error' in message:
                        raise RuntimeError(message['error'])
                    return message['result']
            raise RuntimeError('Codex closed its connection during ' + method)

        await rpc('initialize', {'clientInfo': {'name': 's8-check', 'version': '1'},
                                 'capabilities': {'experimentalApi': True}})
        codex.stdin.write(b'{"method":"initialized"}\n')
        thread = await rpc('thread/start', {'ephemeral': True, 'cwd': str(work)})
        context = {'threadId': thread['thread']['id'], 'server': 'review'}

        async def call(tool, args):
            result = await rpc('mcpServer/tool/call', {**context, 'tool': tool, 'arguments': args})
            if result.get('isError'):
                raise RuntimeError(result['content'])
            return json.loads(result['content'][0]['text'])

        target_args = {k: target[k] for k in ('repo', 'pr')}
        started = await call('start_review', target_args)
        assert started['head'] == target['head'] and not started['reused']
        read_args = {**target_args, 'head': started['head']}
        for _ in range(50):
            findings = await call('read_findings', read_args)
            if findings.get('state') != 'pending':
                break
            await asyncio.sleep(.1)
        reader = await asyncio.create_subprocess_exec(
            str(binary), 'findings', '--repo', target['repo'], '--pr', str(target['pr']),
            '--head', target['head'], env=env, stdout=asyncio.subprocess.PIPE)
        stdout, _ = await reader.communicate()
        assert reader.returncode == 0 and json.loads(stdout) == findings
        finding = findings['findings'][0]
        assert findings['runId'] == started['runId'] and finding['title'] == 'Exact minimum is rejected'
        print(json.dumps(dict(runId=started['runId'], head=started['head'], finding=finding['id'],
                              status=finding['status'], cliMatchesMcp=True)))
    finally:
        if codex and codex.returncode is None:
            codex.terminate()
            await codex.wait()
        fixture.stdin.close()
        await fixture.wait()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='s8-codex-') as directory:
        asyncio.run(asyncio.wait_for(verify(Path(sys.argv[1]).resolve(), Path(directory)), 90))
