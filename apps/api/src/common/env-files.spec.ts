import { API_ENV_FILE_PATHS, WORKER_ENV_FILE_PATHS } from './env-files';

describe('environment file ownership', () => {
  it('loads the HTTP-only layer before the common API configuration', () => {
    expect(API_ENV_FILE_PATHS).toEqual(['.env.api', '.env']);
  });

  it('never exposes the HTTP-only secret file to the worker', () => {
    expect(WORKER_ENV_FILE_PATHS).toEqual(['.env']);
    expect(WORKER_ENV_FILE_PATHS).not.toContain('.env.api');
  });
});
