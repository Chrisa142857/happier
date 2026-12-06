import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  initializeServerSentry: vi.fn(),
  registerProcessHandlers: vi.fn(),
  startServer: vi.fn(async () => {}),
}));

vi.mock('@/app/monitoring/sentry', () => ({
  initializeServerSentry: mocks.initializeServerSentry,
}));
vi.mock('@/utils/process/processHandlers', () => ({
  registerProcessHandlers: mocks.registerProcessHandlers,
}));
vi.mock('@/startServer', () => ({
  startServer: mocks.startServer,
}));

it('starts the light server when the executable entrypoint is evaluated, then exits once it has shut down', async () => {
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  try {
    await import('./main.light');

    await vi.waitFor(() => {
      expect(mocks.startServer).toHaveBeenCalledWith('light');
      expect(exitSpy).toHaveBeenCalledWith(0);
    });
  } finally {
    exitSpy.mockRestore();
  }
});
