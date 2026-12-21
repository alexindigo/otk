// SPDX-License-Identifier: LGPL-3.0-only

/** A process-independent ACP fixture: native session records live in its home. */
export const fakeAcp = String.raw`#!/usr/bin/env python3
import json, pathlib, sys, time, uuid

def send(value):
    print(json.dumps(dict(value, jsonrpc='2.0')), flush=True)

def update(session, role, text):
    send(dict(method='session/update', params=dict(sessionId=session, update=dict(sessionUpdate=role + '_message_chunk', content=dict(type='text', text=text)))))

def scripted_reply(prompt, session, cwd, history):
    mode = {
        'ACP fixture: stream and return': 'finish',
        'ACP fixture: disconnect after prefix': 'disconnect',
    }.get(prompt)
    if mode is None:
        history.write_text('')
        update(session, 'agent', 'ACP end of turn')
        return
    prefix = 'ACP first streamed line\n'
    chunks = [prefix + 'ACP unfinished disconnect tail' if mode == 'disconnect' else prefix]
    history.write_text(json.dumps(dict(prompt=prompt, chunks=chunks)))
    for chunk in chunks:
        update(session, 'agent', chunk)
    release = pathlib.Path(cwd) / '.otk-acp-transcript-release'
    deadline = time.monotonic() + 30
    while not release.exists():
        if time.monotonic() >= deadline:
            raise TimeoutError('ACP transcript fixture was not released')
        time.sleep(0.02)
    release.unlink()
    if mode == 'disconnect':
        raise SystemExit(0)
    chunks.append('ACP final streamed tail')
    history.write_text(json.dumps(dict(prompt=prompt, chunks=chunks)))
    update(session, 'agent', chunks[-1])

def respond(method, params, records, path):
    if method == 'initialize':
        return dict(protocolVersion=1, agentInfo=dict(name='fixture', version='fixture'), agentCapabilities=dict(loadSession=True, sessionCapabilities=dict(list={}, resume={})))
    if method == 'session/list':
        return dict(sessions=list(records.values()))
    if method == 'session/new':
        session = str(uuid.uuid4())
        records[session] = dict(sessionId=session, cwd=params['cwd'], title='ACP fixture')
        path.write_text(json.dumps(records))
        return dict(sessionId=session, configOptions=[])
    session = params['sessionId']
    history = path.parent / session
    if method == 'session/load':
        if history.exists():
            recorded = history.read_text()
            transcript = json.loads(recorded) if recorded else dict(prompt='ACP test prompt', chunks=['ACP end of turn'])
            update(session, 'user', transcript['prompt'])
            for chunk in transcript['chunks']:
                update(session, 'agent', chunk)
        return dict(configOptions=[])
    if method == 'session/resume':
        return dict(configOptions=[])
    if method == 'session/prompt':
        prompt = ''.join(part.get('text', '') for part in params['prompt'] if part.get('type') == 'text')
        scripted_reply(prompt, session, records[session]['cwd'], history)
        return dict(stopReason='end_turn')
    return {}

def main():
    assert sys.argv[1:] == ['acp']
    path = pathlib.Path.home() / '.otk-acp-test-sessions.json'
    records = json.loads(path.read_text()) if path.exists() else {}
    for raw in sys.stdin:
        message = json.loads(raw)
        if 'id' not in message:
            continue
        result = respond(message['method'], message.get('params', {}), records, path)
        send(dict(id=message['id'], result=result))

main()
`;
