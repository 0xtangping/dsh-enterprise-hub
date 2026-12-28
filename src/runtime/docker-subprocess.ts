/** Container-backed subprocess runtime adapted from frozo-ai/dsh-worlds (MIT). */
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { LarkPrincipal } from '../types.ts';
import { buildTenantExtraCredentialsEnv, type ExtraCredentialRuntimeEntry } from '../server/user-credentials.ts';
import type { TenantContainer, TenantContainerManager } from './tenant-container-manager.ts';
import { CollectBuffer } from './collect-buffer.ts';
import { demuxDockerStream } from './docker-client.ts';
import { DockerTenantTerminal } from './docker-terminal.ts';
import { assertTenantCwd, dockerEnvList, dockerExitOutcome, isWithin, quote } from '../utils/path-utils.ts';

function normalizeDockerArgv(argv: readonly string[]): string[] {
  return argv.length && (argv[0].endsWith('/rg') || argv[0] === 'rg') ? ['rg', ...argv.slice(1)] : [...argv];
}

function wrappedArgv(argv: readonly string[], pidFile: string, stdinFile?: string): string[] {
  const redirect = stdinFile ? ` < ${quote(stdinFile)}` : '';
  return ['sh', '-c', `echo $$ > ${quote(pidFile)}; exec "$@"${redirect}`, 'sh', ...normalizeDockerArgv(argv)];
}

const KILL_TREE = `
kill_tree() {
  for child in $(ps -o pid,ppid 2>/dev/null | awk -v parent="$1" '$2==parent{print $1}'); do
    kill_tree "$child" "$2"
  done
  kill -"$2" "$1" 2>/dev/null
}
`;

const TREE_ALIVE = `
tree_alive() {
  kill -0 "$1" 2>/dev/null && return 0
  for child in $(ps -o pid,ppid 2>/dev/null | awk -v parent="$1" '$2==parent{print $1}'); do
    tree_alive "$child" && return 0
  done
  return 1
}
`;

const VALID_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

let hostSubprocessNotFoundClass: (new (message: string, options?: ErrorOptions) => Error) | undefined;

/**
 * Binds the host `@deepseek-ai/dsh-subprocess` `SubprocessExecutableNotFoundError` class
 * so missing executables inside tenant containers match DSH 0.2.2 shell discovery contracts.
 *
 * @param ErrorClass Host `SubprocessExecutableNotFoundError` constructor
 */
export function setHostSubprocessNotFoundErrorClass(ErrorClass: any): void {
  if (typeof ErrorClass !== 'function' || ErrorClass === Error || hostSubprocessNotFoundClass === ErrorClass) return;
  hostSubprocessNotFoundClass = ErrorClass;
  Object.setPrototypeOf(TenantSubprocessExecutableNotFoundError.prototype, ErrorClass.prototype);
  Object.setPrototypeOf(TenantSubprocessExecutableNotFoundError, ErrorClass);
}

/**
 * Error thrown when an executable cannot be resolved inside a tenant container.
 *
 * @date 2026-11-28
 */
export class TenantSubprocessExecutableNotFoundError extends Error {
  public readonly code = 'SUBPROCESS_EXECUTABLE_NOT_FOUND';

  public constructor(message: string, options?: ErrorOptions) {
    if (hostSubprocessNotFoundClass) {
      const instance = new hostSubprocessNotFoundClass(message, options) as TenantSubprocessExecutableNotFoundError;
      Object.setPrototypeOf(instance, TenantSubprocessExecutableNotFoundError.prototype);
      return instance;
    }
    super(message, options);
    this.name = 'SubprocessExecutableNotFoundError';
  }
}

export class DockerTenantSubprocess {
  private readonly terminal: DockerTenantTerminal;
  private readonly manager: TenantContainerManager;
  private readonly principal: LarkPrincipal;
  private readonly extraCredentials?: readonly ExtraCredentialRuntimeEntry[];

  public constructor(
    manager: TenantContainerManager,
    principal: LarkPrincipal,
    extraCredentials?: readonly ExtraCredentialRuntimeEntry[]
  ) {
    this.manager = manager;
    this.principal = principal;
    this.extraCredentials = extraCredentials;
    this.terminal = new DockerTenantTerminal(manager, principal, extraCredentials);
  }

  public async resolveExecutable(
    command: string,
    environment?: Readonly<Record<string, string>>,
    signal?: AbortSignal
  ): Promise<string> {
    signal?.throwIfAborted();
    if (command.endsWith('/rg') || command === 'rg') return 'rg';
    if (command.includes('/') && !command.startsWith('/')) {
      throw new Error(`relative path with separators is not resolvable: ${command}`);
    }
    const container = await this.manager.get(this.principal);
    signal?.throwIfAborted();
    const assignments = Object.entries(environment || {})
      .filter(([key, value]) => VALID_ENV_KEY.test(key) && value !== undefined)
      .map(([key, value]) => `${key}=${quote(value)}`)
      .join(' ');
    const script = command.startsWith('/')
      ? `[ -x ${quote(command)} ] && printf %s ${quote(command)}`
      : `${assignments ? `${assignments} ` : ''}command -v ${quote(command)}`;
    const result = await this.shell(container, script);
    signal?.throwIfAborted();
    const resolved = result.stdout.trim();
    if (result.exitCode !== 0 || !resolved) {
      throw new TenantSubprocessExecutableNotFoundError(`executable not found in tenant container: ${command}`);
    }
    return resolved;
  }

  /**
   * Returns the POSIX terminal environment and default shell inside the tenant container.
   *
   * @param signal Optional cancellation signal
   * @return Container terminal platform and resolved default shell path
   */
  public async terminalEnvironment(signal?: AbortSignal): Promise<{ platform: 'posix'; defaultShell: string }> {
    signal?.throwIfAborted();
    const container = await this.manager.get(this.principal);
    signal?.throwIfAborted();
    const result = await this.shell(container, 'command -v bash 2>/dev/null || command -v sh 2>/dev/null');
    signal?.throwIfAborted();
    const detected = result.exitCode === 0 ? result.stdout.trim().split('\n')[0]?.trim() : '';
    return {
      platform: 'posix',
      defaultShell: detected || '/bin/sh'
    };
  }

  public spawn(spec: any): any {
    const pidFile = `/tmp/.dsh-tenant-${randomUUID()}.pid`;
    const stdoutCollect = typeof spec.stdio.stdout === 'object' ? new CollectBuffer(spec.stdio.stdout) : undefined;
    const stderrCollect = typeof spec.stdio.stderr === 'object' ? new CollectBuffer(spec.stdio.stderr) : undefined;
    const stdoutPipe = spec.stdio.stdout === 'pipe' ? new PassThrough() : undefined;
    const stderrPipe = spec.stdio.stderr === 'pipe' ? new PassThrough() : undefined;
    const stdinPipe = spec.stdio.stdin === 'pipe' ? new PassThrough() : undefined;
    const state: any = {
      pid: -1,
      exited: false,
      terminating: false,
      cancelRequested: false,
      execStarted: false,
      container: undefined,
      socket: undefined
    };
    let resolveDone!: (outcome: any) => void;
    let rejectDone!: (error: unknown) => void;
    const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    done.catch(() => {});

    const handle = {
      get pid() { return state.pid; },
      stdin: stdinPipe,
      stdout: stdoutPipe,
      stderr: stderrPipe,
      collected: {
        ...(stdoutCollect ? { stdout: { readFrom: (offset: number) => stdoutCollect.readFrom(offset) } } : {}),
        ...(stderrCollect ? { stderr: { readFrom: (offset: number) => stderrCollect.readFrom(offset) } } : {})
      },
      done,
      terminate: () => { state.cancelRequested = true; void this.terminate(state, pidFile, spec.graceMs); },
      waitForExit: (signal?: AbortSignal) => this.waitForExit(state, pidFile, signal)
    };

    void this.run(spec, pidFile, state, { stdinPipe, stdoutPipe, stderrPipe, stdoutCollect, stderrCollect })
      .then(resolveDone, rejectDone);
    if (spec.signal) {
      if (spec.signal.aborted) handle.terminate();
      else spec.signal.addEventListener('abort', handle.terminate, { once: true });
    }
    return handle;
  }

  public async spawnTerminal(spec: any): Promise<any> {
    return await this.terminal.spawn(spec);
  }

  private async run(spec: any, pidFile: string, state: any, output: any): Promise<any> {
    spec.signal?.throwIfAborted();
    if (state.cancelRequested) throw new Error('subprocess cancelled before start');
    const container = await this.manager.get(this.principal);
    state.container = container;
    spec.signal?.throwIfAborted();
    if (state.cancelRequested) throw new Error('subprocess cancelled before start');
    this.assertAllowedCwd(container, spec.cwd);
    const writableCwd = isWithin(container.userRoot, spec.cwd);
    if (writableCwd) {
      const created = await this.shell(container, `mkdir -p ${quote(spec.cwd)}`);
      if (state.cancelRequested) throw new Error('subprocess cancelled before start');
      if (created.exitCode !== 0) throw new Error(created.stderr || `cannot create tenant cwd ${spec.cwd}`);
    } else {
      const checked = await this.shell(container, `test -d ${quote(spec.cwd)}`);
      if (state.cancelRequested) throw new Error('subprocess cancelled before start');
      if (checked.exitCode !== 0) throw new Error(`shared tenant cwd does not exist: ${spec.cwd}`);
    }

    let stdinFile: string | undefined;
    if (typeof spec.stdio.stdin === 'object') {
      stdinFile = `${pidFile}.stdin`;
      await this.manager.docker.putFile(
        container.id,
        '/tmp',
        path.posix.basename(stdinFile),
        Buffer.from(spec.stdio.stdin.data, 'utf8')
      );
      if (state.cancelRequested) throw new Error('subprocess cancelled before start');
    }
    if (state.cancelRequested || spec.signal?.aborted) throw new Error('subprocess cancelled before start');
    const execId = await this.manager.docker.createExec(container.id, {
      Cmd: wrappedArgv(spec.argv, pidFile, stdinFile),
      WorkingDir: spec.cwd,
      Env: dockerEnvList(
        container.userRoot,
        buildTenantExtraCredentialsEnv(spec.env, this.principal.key, this.extraCredentials),
        container.extraEnv,
        container.passthroughHostEnv
      ),
      User: container.user,
      AttachStdin: Boolean(output.stdinPipe),
      AttachStdout: true,
      AttachStderr: true
    });
    state.execStarted = true;
    if (state.cancelRequested || spec.signal?.aborted) void this.terminate(state, pidFile, spec.graceMs);

    const spill = await this.prepareSpill(container, pidFile, output);
    let exitCode: number | null;
    try {
      exitCode = await this.attach(execId, state, spec, output, spill);
    } catch (error) {
      state.exited = false;
      state.cancelRequested = true;
      await this.terminate(state, pidFile, spec.graceMs).catch(() => {});
      await this.shell(container, `rm -f ${quote(pidFile)}${stdinFile ? ` ${quote(stdinFile)}` : ''}`).catch(() => {});
      throw error;
    }
    await Promise.all(Object.values(spill).map((entry: any) => entry.tail));
    for (const entry of Object.values(spill) as any[]) {
      if (!entry.overflowed && entry.collector.total > entry.collector.tail.length) entry.collector.spillPath = entry.path;
    }
    await this.shell(container, `rm -f ${quote(pidFile)}${stdinFile ? ` ${quote(stdinFile)}` : ''}`);
    return dockerExitOutcome(exitCode);
  }

  private attach(execId: string, state: any, spec: any, output: any, spill: any): Promise<number | null> {
    return new Promise((resolve, reject) => {
      const request = http.request({
        socketPath: this.manager.docker.socketPath,
        method: 'POST',
        path: `/exec/${encodeURIComponent(execId)}/start`,
        headers: output.stdinPipe
          ? { 'content-type': 'application/json', connection: 'Upgrade', upgrade: 'tcp' }
          : { 'content-type': 'application/json' }
      });
      let carry = Buffer.alloc(0);
      state.blocked = { stdout: false, stderr: false };
      const pause = () => state.transport?.pause();
      const resume = () => { if (!state.blocked.stdout && !state.blocked.stderr) state.transport?.resume(); };
      const onData = (chunk: Buffer) => {
        const demuxed = demuxDockerStream(Buffer.concat([carry, Buffer.from(chunk)]));
        carry = demuxed.rest;
        if (demuxed.stdout.length) {
          output.stdoutCollect?.push(demuxed.stdout);
          this.appendSpill(spill.stdout, demuxed.stdout);
           if (output.stdoutPipe && !output.stdoutPipe.write(demuxed.stdout)) { state.blocked.stdout = true; pause(); }
          if (spec.stdio.stdout === 'inherit') process.stdout.write(demuxed.stdout);
        }
        if (demuxed.stderr.length) {
          output.stderrCollect?.push(demuxed.stderr);
          this.appendSpill(spill.stderr, demuxed.stderr);
           if (output.stderrPipe && !output.stderrPipe.write(demuxed.stderr)) { state.blocked.stderr = true; pause(); }
          if (spec.stdio.stderr === 'inherit') process.stderr.write(demuxed.stderr);
        }
      };
      const settle = async () => {
        if (state.exited || state.settling) return;
        state.settling = true;
        output.stdoutPipe?.end();
        output.stderrPipe?.end();
        try {
          const info = await this.manager.docker.inspectExec(execId);
          state.pid = info?.Pid ?? state.pid;
           state.exited = true;
           resolve(info?.ExitCode ?? null);
         } catch (error) {
           state.settling = false;
           reject(error);
        }
      };
      request.on('response', (response) => {
        clearTimeout(handshakeTimer);
        state.socket = response.socket;
        state.transport = response;
         response.on('data', onData);
         output.stdoutPipe?.on('drain', () => { state.blocked.stdout = false; resume(); });
         output.stderrPipe?.on('drain', () => { state.blocked.stderr = false; resume(); });
        response.on('end', settle);
        response.on('error', reject);
      });
      request.on('upgrade', (_response, socket, head) => {
        clearTimeout(handshakeTimer);
        state.socket = socket;
        state.transport = socket;
        if (head.length) onData(head);
         socket.on('data', onData);
         output.stdoutPipe?.on('drain', () => { state.blocked.stdout = false; resume(); });
         output.stderrPipe?.on('drain', () => { state.blocked.stderr = false; resume(); });
        socket.on('end', settle);
        socket.on('error', reject);
        output.stdinPipe?.on('data', (chunk: Buffer) => socket.write(chunk));
        output.stdinPipe?.on('end', () => socket.end());
      });
      request.on('error', reject);
      const handshakeTimer = setTimeout(() => request.destroy(new Error('Docker exec attach handshake timed out')), 10000);
      handshakeTimer.unref?.();
      request.write(JSON.stringify({ Detach: false, Tty: false }));
      request.end();
    });
  }

  private async shell(container: TenantContainer, script: string): Promise<any> {
    return await this.manager.docker.exec(container.id, ['sh', '-c', script], { user: container.user });
  }

  private assertAllowedCwd(container: TenantContainer, cwd: string): void {
    assertTenantCwd(container.userRoot, container.sharedRoot, cwd, 'subprocess');
  }

  private async terminate(state: any, pidFile: string, graceMs: number): Promise<void> {
    if (!state.execStarted || state.terminating || state.exited) return;
    state.terminating = true;
    const container: TenantContainer = state.container || await this.manager.get(this.principal);
    const kill = async (signal: string) => {
      await this.shell(container, `${KILL_TREE} process=$(cat ${quote(pidFile)} 2>/dev/null); [ -n "$process" ] && kill_tree "$process" ${signal}`).catch(() => {});
    };
    for (let attempt = 0; attempt < 40 && !state.exited; attempt += 1) {
      const pid = await this.shell(container, `cat ${quote(pidFile)} 2>/dev/null`);
      if (pid.stdout.trim()) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (state.exited) return;
    await kill('TERM');
    const timer = setTimeout(() => { if (!state.exited) void kill('KILL'); }, graceMs);
    timer.unref?.();
  }

  private async prepareSpill(container: TenantContainer, pidFile: string, output: any): Promise<any> {
    const result: any = {};
    for (const name of ['stdout', 'stderr']) {
      const collector: CollectBuffer | undefined = output[`${name}Collect`];
      if (!collector || collector.spillCap === undefined) continue;
      const spillPath = `${pidFile}.${name}.spill`;
      await this.shell(container, `: > ${quote(spillPath)}`);
      result[name] = { collector, container, path: spillPath, tail: Promise.resolve(), overflowed: false };
    }
    return result;
  }

  private appendSpill(entry: any, chunk: Buffer): void {
    if (!entry || entry.overflowed) return;
    entry.pendingBytes = (entry.pendingBytes || 0) + chunk.length;
    if (entry.collector.total > entry.collector.spillCap || entry.pendingBytes > 1024 * 1024) {
      entry.overflowed = true;
      entry.tail = entry.tail.then(() => this.shell(entry.container, `rm -f ${quote(entry.path)}`));
      return;
    }
    const encoded = chunk.toString('base64');
    entry.tail = entry.tail.then(async () => {
      await this.shell(entry.container, `printf %s ${quote(encoded)} | base64 -d >> ${quote(entry.path)}`);
      entry.pendingBytes -= chunk.length;
    });
  }

  private async waitForExit(state: any, pidFile: string, signal?: AbortSignal): Promise<boolean> {
    const container: TenantContainer = state.container || await this.manager.get(this.principal);
    while (!signal?.aborted) {
      if (state.exited) return true;
      const result = await this.shell(container, `${TREE_ALIVE} process=$(cat ${quote(pidFile)} 2>/dev/null); if [ -n "$process" ] && tree_alive "$process"; then echo alive; else echo gone; fi`);
      if (result.stdout.trim() === 'gone') return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  }
}

