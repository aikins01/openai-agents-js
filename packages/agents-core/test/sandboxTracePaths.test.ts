import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RunContext } from '../src';
import {
  addSandboxEventSink,
  clearSandboxEventSinks,
  SandboxWorkspaceScope,
  shell,
  type SandboxEvent,
} from '../src/sandbox';
import { Manifest, UnixLocalSandboxClient } from '../src/sandbox/local';
import { scriptedSandboxSession } from '../src/testing';
import {
  setTraceProcessors,
  setTracingDisabled,
  withCustomSpan,
  withTrace,
  type Span,
  type Trace,
  type TracingProcessor,
} from '../src/tracing';

class RecordingProcessor implements TracingProcessor {
  spansEnded: Span<any>[] = [];

  async onTraceStart(_trace: Trace): Promise<void> {}
  async onTraceEnd(_trace: Trace): Promise<void> {}
  async onSpanStart(_span: Span<any>): Promise<void> {}
  async onSpanEnd(span: Span<any>): Promise<void> {
    this.spansEnded.push(span);
  }
  async shutdown(): Promise<void> {}
  async forceFlush(): Promise<void> {}
}

describe('sandbox trace paths', () => {
  afterEach(() => {
    clearSandboxEventSinks();
    setTracingDisabled(true);
    setTraceProcessors([]);
  });

  it('records the effective run-scoped exec workdir', async () => {
    const events: SandboxEvent[] = [];
    addSandboxEventSink((event) => {
      events.push(event);
    });

    const session = scriptedSandboxSession([
      { method: 'execCommand', result: 'default cwd' },
      { method: 'execCommand', result: 'nested cwd' },
    ]);
    const capability = shell();
    capability
      .bind(session)
      .bindWorkspaceScope(SandboxWorkspaceScope.fromCwd('tasks/a'));
    const execCommand = capability.tools()[0] as any;

    await execCommand.invoke(new RunContext(), JSON.stringify({ cmd: 'pwd' }));
    await execCommand.invoke(
      new RunContext(),
      JSON.stringify({ cmd: 'pwd', workdir: 'reports' }),
    );

    const starts = events.filter(
      (event) =>
        event.type === 'sandbox_operation' &&
        event.name === 'sandbox.exec' &&
        event.phase === 'start',
    );
    expect(starts.map((event) => event.data?.workdir)).toEqual([
      'tasks/a',
      'tasks/a/reports',
    ]);
    expect(session.calls.map((call) => (call.args[0] as any).workdir)).toEqual([
      'tasks/a',
      'tasks/a/reports',
    ]);
    session.assertComplete();
  });

  it('records the exit code only on the span that observes the exit', async () => {
    const processor = new RecordingProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(false);
    const rootDir = await mkdtemp(join(tmpdir(), 'agents-core-exit-code-'));

    try {
      const session = await new UnixLocalSandboxClient({
        workspaceBaseDir: rootDir,
      }).create(new Manifest());
      const [execCommand, writeStdin] = shell().bind(session).tools() as any[];
      const context = new RunContext();
      let sessionId: number | undefined;
      const poll = async (chars: string, yieldTimeMs: number) =>
        await writeStdin.invoke(
          context,
          JSON.stringify({
            session_id: sessionId,
            chars,
            yield_time_ms: yieldTimeMs,
          }),
        );

      await withTrace('sandbox exit codes', async () => {
        // The command blocks on each read, so whether it is still running depends only on the
        // input sent, not on timing; the long final yield returns as soon as it exits.
        const started = await execCommand.invoke(
          context,
          JSON.stringify({
            cmd: 'read a; read b; exit 7',
            shell: '/bin/sh',
            login: false,
            tty: false,
            yield_time_ms: 200,
          }),
        );
        sessionId = Number(
          started.match(/Process running with session ID (\d+)/)?.[1],
        );
        expect(sessionId).toBeGreaterThan(0);

        expect(await poll('a\n', 50)).toContain(
          `Process running with session ID ${sessionId}`,
        );
        expect(await poll('b\n', 10_000)).toContain(
          'Process exited with code 7',
        );

        // The backend reports an ended session as exiting with 1, but no process exited here.
        expect(await poll('', 50)).toContain('Process exited with code 1');
      });

      const commandSpans = processor.spansEnded
        .map((span) => span.spanData)
        .filter(
          (data) =>
            data.type === 'custom' &&
            (data.name === 'sandbox.exec' ||
              data.name === 'sandbox.write_stdin'),
        );
      expect(
        commandSpans.map((data) => [
          data.name,
          data.data.exit_code,
          data.data['process.exit.code'],
        ]),
      ).toEqual([
        ['sandbox.exec', undefined, undefined],
        ['sandbox.write_stdin', undefined, undefined],
        ['sandbox.write_stdin', 7, 7],
        ['sandbox.write_stdin', undefined, undefined],
      ]);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it.each([
    {
      tty: false,
      requested: ['undefined', 'undefined', 'function', 'undefined'],
    },
    // Interactive launches never ask for a report, so they start as before with tracing on.
    {
      tty: true,
      requested: ['undefined', 'undefined', 'undefined', 'undefined'],
    },
  ])(
    'asks the local session for an exit report only when tracing is on (tty=$tty)',
    async ({ tty, requested }) => {
      const processor = new RecordingProcessor();
      setTraceProcessors([processor]);
      const rootDir = await mkdtemp(join(tmpdir(), 'agents-core-exit-code-'));

      try {
        const session = await new UnixLocalSandboxClient({
          workspaceBaseDir: rootDir,
        }).create(new Manifest());
        const spawnShellCommand = vi.spyOn(session as any, 'spawnShellCommand');
        const [execCommand] = shell().bind(session).tools() as any[];
        const run = async () =>
          await execCommand.invoke(
            new RunContext(),
            JSON.stringify({
              cmd: 'exit 0',
              shell: '/bin/sh',
              login: false,
              tty,
              yield_time_ms: 10_000,
            }),
          );

        // No trace at all, then a trace with tracing disabled (as a run with `tracingDisabled`
        // gets, whose spans are no-ops), then tracing on.
        setTracingDisabled(true);
        await run();
        await withTrace('sandbox exit codes', run);
        setTracingDisabled(false);
        await withTrace('sandbox exit codes', run);
        // Other sandbox code runs commands inside its own spans; those spans keep their data as is.
        await withTrace('sandbox exit codes', async () => {
          await withCustomSpan(
            async () =>
              await session.execCommand({
                cmd: 'exit 0',
                shell: '/bin/sh',
                login: false,
                tty,
                yieldTimeMs: 2_000,
              }),
            { data: { name: 'sandbox.memory', data: {} } },
          );
        });

        expect(
          spawnShellCommand.mock.calls.map(
            ([, args]) => typeof (args as any).onCommandExit,
          ),
        ).toEqual(requested);
      } finally {
        await rm(rootDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    // textCode is the code in the text returned to the model. It can differ from the span's
    // exitCode, which is set only when the session attributes the exit to the command.
    {
      tty: false,
      cmd: 'exit 127',
      shell: '/bin/sh',
      exitCode: 127,
      textCode: 127,
    },
    // The shell started, so a missing program inside the command is the command's own exit.
    {
      tty: false,
      cmd: 'nosuchcmd',
      shell: '/bin/sh',
      exitCode: 127,
      textCode: 127,
    },
    {
      tty: false,
      cmd: 'true',
      shell: '/missing/sh',
      exitCode: undefined,
      textCode: 1,
    },
    {
      tty: false,
      cmd: 'kill -TERM $$',
      shell: '/bin/sh',
      exitCode: 143,
      textCode: 1,
    },
    {
      tty: true,
      cmd: 'exit 127',
      shell: '/bin/sh',
      exitCode: undefined,
      textCode: 127,
    },
  ])(
    'records exit code $exitCode for $cmd (tty=$tty)',
    async ({ tty, cmd, shell: shellPath, exitCode, textCode }) => {
      const processor = new RecordingProcessor();
      setTraceProcessors([processor]);
      setTracingDisabled(false);
      const rootDir = await mkdtemp(join(tmpdir(), 'agents-core-exit-code-'));

      try {
        const session = await new UnixLocalSandboxClient({
          workspaceBaseDir: rootDir,
        }).create(new Manifest());
        const [execCommand] = shell().bind(session).tools() as any[];

        const output = await withTrace(
          'sandbox exit codes',
          async () =>
            await execCommand.invoke(
              new RunContext(),
              JSON.stringify({
                cmd,
                shell: shellPath,
                login: false,
                tty,
                yield_time_ms: 10_000,
              }),
            ),
        );

        expect(output).toContain(`Process exited with code ${textCode}\n`);
        const execSpan = processor.spansEnded
          .map((span) => span.spanData)
          .find(
            (data) => data.type === 'custom' && data.name === 'sandbox.exec',
          );
        expect(execSpan?.data.exit_code).toBe(exitCode);
        expect(execSpan?.data['process.exit.code']).toBe(exitCode);
      } finally {
        await rm(rootDir, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    'passes only plain data to sessions with tracing on (tty=%s)',
    async (tty) => {
      setTraceProcessors([new RecordingProcessor()]);
      setTracingDisabled(false);
      // Adapters may clone, serialize, or forward their arguments, which fails on a function.
      const session: any = {
        execCommand: async (args: unknown) => {
          structuredClone(args);
          return 'Process exited with code 0\n';
        },
      };
      const [execCommand] = shell().bind(session).tools() as any[];

      const output = await withTrace(
        'sandbox exit codes',
        async () =>
          await execCommand.invoke(
            new RunContext(),
            JSON.stringify({ cmd: 'true', tty, login: false }),
          ),
      );

      expect(output).toContain('Process exited with code 0');
    },
  );

  it('records an exit seen by two waiting polls on one span only', async () => {
    const processor = new RecordingProcessor();
    setTraceProcessors([processor]);
    setTracingDisabled(false);
    const rootDir = await mkdtemp(join(tmpdir(), 'agents-core-exit-code-'));

    try {
      const session = await new UnixLocalSandboxClient({
        workspaceBaseDir: rootDir,
      }).create(new Manifest());
      const [execCommand, writeStdin] = shell().bind(session).tools() as any[];
      const context = new RunContext();

      const outputs = await withTrace('sandbox exit codes', async () => {
        const started = await execCommand.invoke(
          context,
          JSON.stringify({
            cmd: 'read a; exit 5',
            shell: '/bin/sh',
            login: false,
            yield_time_ms: 100,
          }),
        );
        const sessionId = Number(
          started.match(/Process running with session ID (\d+)/)?.[1],
        );
        expect(sessionId).toBeGreaterThan(0);
        // The first poll sends nothing and waits; the second sends the line that ends the
        // command, so both are waiting when it exits.
        return await Promise.all(
          ['', 'x\n'].map(
            async (chars) =>
              await writeStdin.invoke(
                context,
                JSON.stringify({
                  session_id: sessionId,
                  chars,
                  yield_time_ms: 10_000,
                }),
              ),
          ),
        );
      });

      for (const output of outputs) {
        expect(output).toContain('Process exited with code 5\n');
      }
      const recorded = processor.spansEnded
        .map((span) => span.spanData)
        .filter(
          (data) =>
            data.type === 'custom' && data.name === 'sandbox.write_stdin',
        )
        .map((data) => data.data.exit_code);
      expect(recorded.sort()).toEqual([5, undefined]);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});
