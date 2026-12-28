/** Container-backed PTY adapted from frozo-ai/dsh-worlds (MIT). */
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { LarkPrincipal } from '../types.ts';
import { buildTenantExtraCredentialsEnv, type ExtraCredentialRuntimeEntry } from '../server/user-credentials.ts';
import type { TenantContainer, TenantContainerManager } from './tenant-container-manager.ts';
import { dockerApi } from './docker-client.ts';
import { assertTenantCwd, dockerEnvList, dockerExitOutcome, isWithin, quote } from '../utils/path-utils.ts';

export function parseTerminalProcessGroup(statLine: string): number | undefined {
  const close = statLine.lastIndexOf(')');
  if (close === -1) return undefined;
  const value = Number(statLine.slice(close + 2).trim().split(/\s+/)[5]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function processState(statLine: string): string | undefined {
  const close = statLine.lastIndexOf(')');
  return close === -1 ? undefined : statLine.slice(close + 2).trim().split(/\s+/)[0];
}

const KNOWN_SHELL_NAMES = new Set(['zsh', 'bash', 'fish', 'sh', 'dash', 'ash', 'ksh', 'tcsh', 'csh']);

export class DockerTenantTerminal {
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
  }

  public async spawn(spec: any): Promise<any> {
    spec.signal?.throwIfAborted();
    const container = await this.manager.get(this.principal);
    spec.signal?.throwIfAborted();
    this.assertAllowedCwd(container, spec.cwd);
    if (isWithin(container.userRoot, spec.cwd)) await this.shell(container, `mkdir -p ${quote(spec.cwd)}`);
    else if ((await this.shell(container, `test -d ${quote(spec.cwd)}`)).exitCode !== 0) throw new Error(`shared tenant cwd does not exist: ${spec.cwd}`);
    spec.signal?.throwIfAborted();

    let launchArgv = [...spec.argv];
    const firstArg = launchArgv[0];
    if (typeof firstArg === 'string' && firstArg.startsWith('/') && KNOWN_SHELL_NAMES.has(path.posix.basename(firstArg))) {
      const probe = await this.shell(container, `[ -x ${quote(firstArg)} ]`);
      if (probe.exitCode !== 0) {
        const fallback = await this.shell(container, 'command -v bash 2>/dev/null || command -v sh 2>/dev/null');
        const resolved = fallback.exitCode === 0 ? fallback.stdout.trim().split('\n')[0]?.trim() : '';
        launchArgv = [resolved || '/bin/sh', ...launchArgv.slice(1)];
      }
    }

    const pidFile = `/tmp/.dsh-tenant-tty-${randomUUID()}.pid`;
    const state: any = { pid: -1, exited: false, cancelRequested: false, socket: undefined, containerPid: undefined, container };
    const execId = await this.manager.docker.createExec(container.id, {
      Cmd: ['sh', '-c', `echo $$ > ${quote(pidFile)}; exec "$@"`, 'sh', ...launchArgv],
      WorkingDir: spec.cwd,
      Env: dockerEnvList(
        container.userRoot,
        buildTenantExtraCredentialsEnv(spec.env, this.principal.key, this.extraCredentials),
        container.extraEnv,
        container.passthroughHostEnv
      ),
      User: container.user,
      Tty: true,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true
    });

    state.execId = execId;
    state.cancelRequested = Boolean(spec.signal?.aborted);
    const output = new PassThrough();
    const requestCancellation = () => {
      state.cancelRequested = true;
      if (state.containerPid || state.socket) void this.terminate(container, state, spec.graceMs, execId, output, resolveDone);
    };
    let resolveDone!: (outcome: any) => void;
    let rejectDone!: (error: unknown) => void;
    const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    done.catch(() => {});
    spec.signal?.addEventListener('abort', requestCancellation, { once: true });
    try {
      await this.attach(execId, state, output, resolveDone, rejectDone);
    } catch (error) {
      await this.shell(container, `process=$(cat ${quote(pidFile)} 2>/dev/null); [ -n "$process" ] && kill -TERM "$process" 2>/dev/null || true`).catch(() => {});
      throw error;
    }
    await dockerApi(this.manager.docker.socketPath, 'POST', `/exec/${encodeURIComponent(execId)}/resize?h=${spec.rows}&w=${spec.cols}`, undefined, { raw: true });

    for (let attempt = 0; attempt < 40 && state.containerPid === undefined; attempt += 1) {
      const result = await this.shell(container, `cat ${quote(pidFile)} 2>/dev/null`);
      const pid = Number(result.stdout.trim());
      if (Number.isFinite(pid) && pid > 0) state.containerPid = pid;
      else await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const info = await this.manager.docker.inspectExec(execId);
    state.pid = info?.Pid ?? state.containerPid ?? -1;

    if (state.cancelRequested || spec.signal?.aborted) {
      await this.terminate(container, state, spec.graceMs, execId, output, resolveDone);
    }

    return {
      get pid() { return state.pid; },
      output,
      done,
      async write(data: string) { if (!state.exited) state.socket?.write(data); },
      inspectForeground: () => this.inspectForeground(container, state),
      signalForeground: (signal: string) => this.signalForeground(container, state, signal),
      terminate: () => this.terminate(container, state, spec.graceMs, execId, output, resolveDone),
      resize: (rows: number, cols: number) => dockerApi(
        this.manager.docker.socketPath,
        'POST',
        `/exec/${encodeURIComponent(execId)}/resize?h=${rows}&w=${cols}`,
        undefined,
        { raw: true }
      )
    };
  }

  private attach(execId: string, state: any, output: PassThrough, resolveDone: Function, rejectDone: Function): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = http.request({
        socketPath: this.manager.docker.socketPath,
        method: 'POST',
        path: `/exec/${encodeURIComponent(execId)}/start`,
        headers: { 'content-type': 'application/json', connection: 'Upgrade', upgrade: 'tcp' }
      });
      request.on('upgrade', (_response, socket, head) => {
        clearTimeout(handshakeTimer);
        state.socket = socket;
        if (head.length) output.write(head);
         socket.on('data', (chunk) => { if (!output.write(chunk)) socket.pause(); });
         output.on('drain', () => socket.resume());
        socket.on('end', () => { void this.settle(execId, state, output, resolveDone, rejectDone); });
        socket.on('error', rejectDone);
        resolve();
      });
      request.on('response', (response) => {
        clearTimeout(handshakeTimer);
        state.socket = response.socket;
         response.on('data', (chunk) => { if (!output.write(chunk)) response.pause(); });
         output.on('drain', () => response.resume());
        response.on('end', () => { void this.settle(execId, state, output, resolveDone, rejectDone); });
        response.on('error', rejectDone);
        resolve();
      });
      request.on('error', (error) => { reject(error); rejectDone(error); });
      const handshakeTimer = setTimeout(() => request.destroy(new Error('Docker terminal attach handshake timed out')), 10000);
      handshakeTimer.unref?.();
      request.write(JSON.stringify({ Detach: false, Tty: true }));
      request.end();
    });
  }

  private async settle(execId: string, state: any, output: PassThrough, resolveDone: Function, rejectDone: Function): Promise<void> {
    if (state.exited) return;
    state.exited = true;
    output.end();
    try {
      const info = await this.manager.docker.inspectExec(execId);
      resolveDone(dockerExitOutcome(info?.ExitCode ?? null));
    } catch (error) {
      rejectDone(error);
    }
  }

  private async inspectForeground(container: TenantContainer, state: any): Promise<any | undefined> {
    if (!state.containerPid || state.exited) return undefined;
    const result = await this.shell(container, `cat /proc/${state.containerPid}/stat 2>/dev/null`);
    const processGroupId = parseTerminalProcessGroup(result.stdout);
    if (!processGroupId) return undefined;
    const leader = await this.shell(container, `cat /proc/${processGroupId}/stat 2>/dev/null`);
    const syscall = await this.shell(container, `cat /proc/${processGroupId}/syscall 2>/dev/null`);
    const fields = syscall.stdout.trim().split(/\s+/);
    const syscallNumber = Number(fields[0]);
    const fileDescriptor = Number(fields[1]);
    const blockedOnStdinRead = (syscallNumber === 0 || syscallNumber === 63) && fileDescriptor === 0;
    return {
      processGroupId,
      inputWaiting: Boolean(leader.stdout.trim() && processState(leader.stdout) === 'S' && blockedOnStdinRead)
    };
  }

  private async signalForeground(container: TenantContainer, state: any, signal: string): Promise<number> {
    const foreground = await this.inspectForeground(container, state);
    if (!foreground) throw new Error('no foreground process group');
    const normalized = signal.replace('SIG', '');
    await this.shell(container, `kill -${normalized} -${foreground.processGroupId} 2>/dev/null || kill -${normalized} ${foreground.processGroupId}`);
    return foreground.processGroupId;
  }

  private async terminate(
    container: TenantContainer,
    state: any,
    graceMs: number,
    execId: string,
    output: PassThrough,
    resolveDone: Function
  ): Promise<void> {
    if (state.exited || !state.containerPid) {
      state.socket?.end();
      return;
    }
    const pid = state.containerPid;
    const killTree = async (signal: string) => {
      await this.shell(container, `kill_tree() { for child in $(ps -o pid,ppid 2>/dev/null | awk -v parent="$1" '$2==parent{print $1}'); do kill_tree "$child" "$2"; done; kill -"$2" "$1" 2>/dev/null; }; kill_tree ${pid} ${signal}`).catch(() => {});
    };
    await killTree('TERM');
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && !state.exited) {
      if ((await this.shell(container, `kill -0 ${pid} 2>/dev/null && echo alive || echo gone`)).stdout.trim() === 'gone') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!state.exited) await killTree('KILL');
    state.socket?.end();
    if (!state.exited) await this.settle(execId, state, output, resolveDone, () => {});
  }

  private async shell(container: TenantContainer, script: string): Promise<any> {
    return await this.manager.docker.exec(container.id, ['sh', '-c', script], { user: container.user });
  }

  private assertAllowedCwd(container: TenantContainer, cwd: string): void {
    assertTenantCwd(container.userRoot, container.sharedRoot, cwd, 'terminal');
  }
}

