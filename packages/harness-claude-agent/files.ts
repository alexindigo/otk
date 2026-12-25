// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import type { Process } from "@otk/contract";
import { claudeFolder } from "./environment.ts";
import { AdapterFailure, unavailable } from "./failure.ts";

/** Runs in the place. It follows no link below the Claude folder, opens regular
 * files only, and ends every answer with a length the reader checks. */
const program = String.raw`
import hashlib, json, os, re, shutil, stat, sys

NAME = re.compile(r'[A-Za-z0-9._-]+')
UUID = re.compile(r'[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}')
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE = os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK

class Refused(Exception): pass

def answer(value, body=b''):
    out = sys.stdout.buffer
    out.write(json.dumps({**value, 'bytes': len(body)}).encode() + b'\n')
    out.write(body)
    out.flush()

def projects():
    root = os.environ.get('CLAUDE_CONFIG_DIR') or os.path.expanduser('~/.claude')
    return os.open(os.path.join(os.path.realpath(root), 'projects'), DIRECTORY)

def names(*parts):
    for part in parts:
        if part in ('.', '..') or not NAME.fullmatch(part): raise Refused('unsafe name')

def enter(parent, *parts):
    names(*parts)
    fd = os.dup(parent)
    for part in parts:
        try: child = os.open(part, DIRECTORY, dir_fd=fd)
        finally: os.close(fd)
        fd = child
    return fd

def regular(parent, name, flags=os.O_RDONLY, mode=0o600):
    fd = os.open(name, flags | FILE, mode, dir_fd=parent)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise Refused('not a regular file')
    return fd

def facts(info):
    return {'size': info.st_size, 'mtime': info.st_mtime_ns // 1000000, 'inode': info.st_ino}

def scan(top, wanted):
    rows = []
    for project in sorted(os.listdir(top)):
        if not NAME.fullmatch(project): continue
        if not stat.S_ISDIR(os.stat(project, dir_fd=top, follow_symlinks=False).st_mode): continue
        fd = enter(top, project)
        try:
            entries = [i + '.jsonl' for i in wanted] if wanted is not None else os.listdir(fd)
            for name in entries:
                if not name.endswith('.jsonl') or not UUID.fullmatch(name[:-6]): continue
                try: info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                except FileNotFoundError: continue
                if stat.S_ISREG(info.st_mode):
                    rows.append({'project': project, 'id': name[:-6], **facts(info)})
        finally: os.close(fd)
    return rows

def span(fd, start, end):
    os.lseek(fd, start, os.SEEK_SET)
    chunks = []
    while start < end:
        chunk = os.read(fd, min(end - start, 1 << 20))
        if not chunk: break
        chunks.append(chunk)
        start += len(chunk)
    return b''.join(chunks)

def ends(fd, size, limit, most):
    # Whole lines only: the start up to its last line end, and the last part.
    if size <= limit * 2: return [span(fd, 0, size)]
    head = span(fd, 0, limit)
    while b'\n' not in head and len(head) < min(size, most):
        head += span(fd, len(head), min(size, len(head) + limit))
    tail = span(fd, size - limit, size)
    return [head[:head.rfind(b'\n') + 1], tail[tail.find(b'\n') + 1:]]

def summaries(top, args):
    rows = []
    for file in args['files']:
        try:
            parent = enter(top, file['project'])
            try: fd = regular(parent, file['id'] + '.jsonl')
            finally: os.close(parent)
        except (OSError, Refused): continue
        try:
            info = os.fstat(fd)
            since = file.get('from', 0)
            grown = 0 < since <= info.st_size <= since + args['limit']
            parts = [span(fd, since, info.st_size)] if grown else ends(fd, info.st_size, args['limit'], args['most'])
            rows.append({'id': file['id'], **facts(info), 'grown': grown, 'text': [p.decode('utf-8', 'replace') for p in parts]})
        finally: os.close(fd)
    return rows

def transcript(top, args):
    path = [args['project'], *([args['id'], *args['subpath'].split('/')[:-1]] if args.get('subpath') else [])]
    name = args['subpath'].split('/')[-1] if args.get('subpath') else args['id']
    names(name)
    return enter(top, *path), name

def load(top, args):
    parent, name = transcript(top, args)
    try:
        fd = regular(parent, name + '.jsonl')
        try:
            meta = os.open(name + '.meta.json', os.O_RDONLY | FILE, dir_fd=parent) if args.get('subpath') else None
        except FileNotFoundError: meta = None
    finally: os.close(parent)
    info = os.fstat(fd)
    start = args.get('offset', 0)
    if start:
        seen = span(fd, max(0, start - 1024), start)
        if info.st_size < start or hashlib.sha256(seen).hexdigest() != args.get('check'): start = 0
    body = span(fd, start, info.st_size)
    # A line still being written is read next time.
    body = body[:body.rfind(b'\n') + 1]
    extra = json.loads(span(meta, 0, 1 << 20)) if meta is not None else None
    answer({**facts(info), 'offset': start, 'meta': extra}, body)

def append(top, args):
    data = sys.stdin.buffer.read()
    if len(data) != args['bytes']: raise Refused('incomplete input')
    parent, name = transcript(top, args)
    name += '.jsonl'
    try:
        try: fd = regular(parent, name, os.O_RDWR | os.O_APPEND)
        except FileNotFoundError:
            draft = '.' + name + '.' + str(os.getpid())
            fd = regular(parent, draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
            try:
                with os.fdopen(fd, 'wb') as file:
                    file.write(data)
                    file.flush()
                    os.fsync(file.fileno())
                os.link(draft, name, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
            finally: os.unlink(draft, dir_fd=parent)
        else:
            with os.fdopen(fd, 'r+b', buffering=0) as file:
                size = os.fstat(file.fileno()).st_size
                if size and span(file.fileno(), size - 1, size) != b'\n': data = b'\n' + data
                while data: data = data[file.write(data):]
                os.fsync(file.fileno())
    finally: os.close(parent)
    answer({})

def remove(top, args):
    names(args['id'])
    parent = enter(top, args['project'])
    try:
        os.close(regular(parent, args['id'] + '.jsonl'))
        try: info = os.stat(args['id'], dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError: info = None
        if info and stat.S_ISDIR(info.st_mode): shutil.rmtree(args['id'], dir_fd=parent)
        os.unlink(args['id'] + '.jsonl', dir_fd=parent)
    finally: os.close(parent)
    answer({})

def prompt(line):
    # A cheap look first: most lines are answers and tool output.
    if b'"type":"user"' not in line and b'"queued_command"' not in line: return None
    try: row = json.loads(line)
    except ValueError: return None
    if not isinstance(row, dict) or row.get('isSidechain') or row.get('isMeta') or row.get('isCompactSummary'): return None
    queued = row.get('attachment') if row.get('type') == 'attachment' else None
    if isinstance(queued, dict) and queued.get('type') == 'queued_command':
        if queued.get('commandMode') != 'prompt' or queued.get('isMeta'): return None
        uuid, content, origin = queued.get('source_uuid'), queued.get('prompt'), queued.get('origin')
    elif row.get('type') == 'user' and isinstance(row.get('message'), dict):
        uuid, content, origin = row.get('uuid'), row['message'].get('content'), row.get('origin')
    else: return None
    blocks = [{'type': 'text', 'text': content}] if isinstance(content, str) else content
    if not uuid or not isinstance(blocks, list): return None
    result = []
    for block in blocks:
        if not isinstance(block, dict) or block.get('type') == 'tool_result': return None
        source = block.get('source')
        if isinstance(source, dict) and isinstance(source.get('data'), str):
            data = source['data']
            size = len(data.encode()) if source.get('type') == 'text' else len(data) * 3 // 4 - data[-2:].count('=')
            block = {**block, 'source': {**source, 'data': None, 'size': size}}
        result.append(block)
    return {'uuid': uuid, 'timestamp': row.get('timestamp'), 'content': result, 'origin': origin}

def prompts(top, args):
    # Backwards from the end, until enough prompts or the byte limit.
    rows = []
    parent = enter(top, args['project'])
    try: fd = regular(parent, args['id'] + '.jsonl')
    finally: os.close(parent)
    try:
        end = os.fstat(fd).st_size
        floor, rest = max(0, end - args['most']), b''
        while end > floor and len(rows) < args['count']:
            start = max(floor, end - (1 << 20))
            block = span(fd, start, end) + rest
            lines = block.split(b'\n')
            rest = lines.pop(0)
            if start == 0: lines, rest = [rest, *lines], b''
            for line in reversed(lines):
                row = prompt(line)
                if row and len(rows) < args['count']: rows.append(row)
            end = start
    finally: os.close(fd)
    return rows

def agents(top, args):
    rows = []
    def visit(fd, path):
        for name in sorted(os.listdir(fd)):
            if not NAME.fullmatch(name): continue
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                child = enter(fd, name)
                try: visit(child, [*path, name])
                finally: os.close(child)
            elif stat.S_ISREG(info.st_mode) and name.endswith('.jsonl'):
                meta = None
                try:
                    file = regular(fd, name[:-6] + '.meta.json')
                    try: meta = json.loads(span(file, 0, 1 << 20))
                    finally: os.close(file)
                except (OSError, ValueError, Refused): pass
                rows.append({'subpath': '/'.join([*path, name[:-6]]), 'meta': meta, **facts(info)})
    try: fd = enter(top, args['project'], args['id'])
    except FileNotFoundError: return rows
    try: visit(fd, [])
    finally: os.close(fd)
    return rows

def main():
    operation, args = sys.argv[1], json.loads(sys.argv[2])
    try: top = projects()
    except FileNotFoundError:
        if operation == 'scan': return answer({'rows': []})
        return answer({'error': 'absent'})
    try:
        if operation == 'scan': answer({'rows': scan(top, args.get('ids'))})
        elif operation == 'summaries': answer({'rows': summaries(top, args)})
        elif operation == 'agents': answer({'rows': agents(top, args)})
        elif operation == 'prompts': answer({'rows': prompts(top, args)})
        elif operation == 'load': load(top, args)
        elif operation == 'append': append(top, args)
        elif operation == 'remove': remove(top, args)
    except FileNotFoundError: answer({'error': 'absent'})
    except (OSError, Refused, ValueError) as error: answer({'error': 'refused', 'reason': type(error).__name__})

main()
`;

export interface FileFacts {
  size: number;
  mtime: number;
  inode: number;
}
export interface TranscriptFile extends FileFacts {
  /** The folder Claude Code keeps this project's sessions in. */
  project: string;
  id: string;
}
export interface TranscriptKey {
  project: string;
  id: string;
  subpath?: string;
}
export interface StoredPrompt {
  uuid: string;
  timestamp?: string;
  content: unknown;
  origin?: unknown;
}
type Answer = Record<string, unknown> & { error?: string };

async function bytes(stream: ReadableStream<Uint8Array>) {
  return new Uint8Array(await new Response(stream as BodyInit).arrayBuffer());
}

/** Claude Code's own session files, reached with short commands in the place. */
export class PlaceFiles {
  constructor(
    private readonly process: Pick<Process, "run" | "output">,
    private readonly timeoutms = 60_000,
  ) {}

  async #run(
    operation: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    stdin?: Uint8Array,
  ): Promise<{ answer: Answer; body: Uint8Array }> {
    signal.throwIfAborted();
    const call = {
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutms)]),
    };
    let output: Uint8Array;
    try {
      const { handle } = await this.process.run({
        argv: [
          "python3",
          "-I",
          "-c",
          program,
          operation,
          JSON.stringify(args),
        ],
        ...claudeFolder(),
        ...(stdin && { stdin }),
      }, call);
      const streams = await this.process.output({ handle }, call);
      void streams.stderr.pipeTo(new WritableStream()).catch(() => {});
      output = await bytes(streams.stdout);
    } catch (cause) {
      signal.throwIfAborted();
      if (cause instanceof AdapterFailure) throw cause;
      throw unavailable("The container could not read Claude Code's sessions.");
    }
    signal.throwIfAborted();
    const end = output.indexOf(10), body = output.subarray(end + 1);
    const answer = end > 0
      ? parseJson<Answer>(new TextDecoder().decode(output.subarray(0, end)))
      : undefined;
    // A command that was cut off never looks like an empty answer.
    if (!answer || answer.bytes !== body.length) {
      throw stdin
        ? new AdapterFailure(
          "native.unknown",
          "The container did not confirm the change.",
          "unknown",
        )
        : unavailable("The container could not read Claude Code's sessions.");
    }
    if (answer.error === "absent") throw sessionAbsent();
    if (answer.error) {
      throw unavailable("Claude Code's session files cannot be used safely.");
    }
    return { answer, body };
  }

  async #rows<T>(
    operation: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    return (await this.#run(operation, args, signal)).answer.rows as T[];
  }

  /** Every session file, or only the named sessions. The newest file wins when
   * two projects hold the same session. */
  async scan(signal: AbortSignal, ids?: readonly string[]) {
    const newest = new Map<string, TranscriptFile>();
    for (
      const row of await this.#rows<TranscriptFile>("scan", { ids }, signal)
    ) {
      const known = newest.get(row.id);
      if (!known || known.mtime < row.mtime) newest.set(row.id, row);
    }
    return [...newest.values()].sort((a, b) =>
      b.mtime - a.mtime || (a.id < b.id ? 1 : -1)
    );
  }

  summaries(
    files: readonly { project: string; id: string; from?: number }[],
    limits: { limit: number; most: number },
    signal: AbortSignal,
  ) {
    return this.#rows<
      FileFacts & { id: string; grown: boolean; text: string[] }
    >(
      "summaries",
      { files, ...limits },
      signal,
    );
  }

  /** The last prompts of a session, newest first, without attached data. */
  prompts(
    key: TranscriptKey,
    limits: { count: number; most: number },
    signal: AbortSignal,
  ) {
    return this.#rows<StoredPrompt>("prompts", { ...key, ...limits }, signal);
  }

  agents(key: TranscriptKey, signal: AbortSignal) {
    return this.#rows<FileFacts & { subpath: string; meta: unknown }>(
      "agents",
      { ...key },
      signal,
    );
  }

  async load(
    key: TranscriptKey,
    known: { offset: number; check: string } | undefined,
    signal: AbortSignal,
  ) {
    const { answer, body } = await this.#run(
      "load",
      { ...key, ...known },
      signal,
    );
    const { size, mtime, inode, offset, meta } = answer as unknown as
      & FileFacts
      & { offset: number; meta: unknown };
    return { size, mtime, inode, offset, meta, body };
  }

  async append(key: TranscriptKey, lines: string, signal: AbortSignal) {
    const data = new TextEncoder().encode(lines);
    await this.#run("append", { ...key, bytes: data.length }, signal, data);
  }

  async remove(key: TranscriptKey, signal: AbortSignal) {
    await this.#run("remove", { ...key }, signal, new Uint8Array());
  }
}

export function sessionAbsent(): AdapterFailure {
  return new AdapterFailure(
    "session",
    "That session is no longer available.",
    "rejected",
    { sessionAbsent: true },
  );
}
