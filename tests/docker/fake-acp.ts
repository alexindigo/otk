// SPDX-License-Identifier: LGPL-3.0-only

/** A process-independent ACP fixture: native session records live in its home. */
export const fakeAcp = String.raw`#!/usr/bin/env python3
import json, pathlib, sys, uuid

def send(value):
    print(json.dumps(dict(value, jsonrpc='2.0')), flush=True)

def update(session, role, text):
    send(dict(method='session/update', params=dict(sessionId=session, update=dict(sessionUpdate=role + '_message_chunk', content=dict(type='text', text=text)))))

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
    if method == 'session/load':
        if (path.parent / session).exists():
            update(session, 'user', 'ACP test prompt')
            update(session, 'agent', 'ACP end of turn')
        return dict(configOptions=[])
    if method == 'session/resume':
        return dict(configOptions=[])
    if method == 'session/prompt':
        (path.parent / session).touch()
        update(session, 'agent', 'ACP end of turn')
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
