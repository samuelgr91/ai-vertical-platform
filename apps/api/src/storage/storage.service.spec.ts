import { ConfigService } from '@nestjs/config';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { StorageService } from './storage.service';

function configWith(values: Record<string, string | undefined>): ConfigService {
  return {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
}

function fakeFile(
  overrides: Partial<Express.Multer.File> = {},
): Express.Multer.File {
  return {
    fieldname: 'file',
    originalname: 'exame.pdf',
    encoding: '7bit',
    mimetype: 'application/pdf',
    size: 4,
    buffer: Buffer.from('test'),
    destination: '',
    filename: '',
    path: '',
    stream: undefined as never,
    ...overrides,
  };
}

describe('StorageService', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'storage-spec-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('defaults to local storage when STORAGE_TYPE is unset', async () => {
    const service = new StorageService(configWith({ STORAGE_PATH: tmpDir }));
    const result = await service.saveFile(fakeFile(), 'tenant-a');

    expect(result.publicUrl).toMatch(/^\/uploads\/tenant-a\//);
    expect(result.storagePath).toMatch(/^tenant-a\/[0-9a-f]{32}\.pdf$/);
    const saved = await fs.readFile(
      path.join(tmpDir, result.storagePath),
      'utf-8',
    );
    expect(saved).toBe('test');
  });

  it('isolates files per tenant in separate directories', async () => {
    const service = new StorageService(configWith({ STORAGE_PATH: tmpDir }));
    const a = await service.saveFile(fakeFile(), 'tenant-a');
    const b = await service.saveFile(fakeFile(), 'tenant-b');

    expect(a.storagePath.startsWith('tenant-a/')).toBe(true);
    expect(b.storagePath.startsWith('tenant-b/')).toBe(true);
    expect(a.storagePath).not.toBe(b.storagePath);
  });

  it('generates a unique filename preserving the original extension', async () => {
    const service = new StorageService(configWith({ STORAGE_PATH: tmpDir }));
    const first = await service.saveFile(fakeFile(), 'tenant-a');
    const second = await service.saveFile(fakeFile(), 'tenant-a');

    expect(first.storagePath).not.toBe(second.storagePath);
    expect(path.extname(first.storagePath)).toBe('.pdf');
  });

  it('deleteFile removes a locally stored file', async () => {
    const service = new StorageService(configWith({ STORAGE_PATH: tmpDir }));
    const saved = await service.saveFile(fakeFile(), 'tenant-a');
    const fullPath = path.join(tmpDir, saved.storagePath);

    await expect(fs.access(fullPath)).resolves.toBeUndefined();
    await service.deleteFile(saved.storagePath);
    await expect(fs.access(fullPath)).rejects.toThrow();
  });

  it('deleteFile is a no-op for a missing file (idempotent)', async () => {
    const service = new StorageService(configWith({ STORAGE_PATH: tmpDir }));
    await expect(
      service.deleteFile('tenant-a/nao-existe.pdf'),
    ).resolves.toBeUndefined();
  });

  it('falls back to local when cloudinary credentials are incomplete', async () => {
    const service = new StorageService(
      configWith({
        STORAGE_TYPE: 'cloudinary',
        CLOUDINARY_CLOUD_NAME: 'demo',
        // API key/secret missing on purpose
        STORAGE_PATH: tmpDir,
      }),
    );
    const result = await service.saveFile(fakeFile(), 'tenant-a');
    expect(result.publicUrl).toMatch(/^\/uploads\//);
  });

  it('falls back to local when R2 endpoint is missing', async () => {
    const service = new StorageService(
      configWith({ STORAGE_TYPE: 'r2', STORAGE_PATH: tmpDir }),
    );
    const result = await service.saveFile(fakeFile(), 'tenant-a');
    expect(result.publicUrl).toMatch(/^\/uploads\//);
  });
});
