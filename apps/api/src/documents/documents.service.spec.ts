import { BadRequestException } from '@nestjs/common';
import { DocumentStatus, KnowledgeScope } from '../generated/prisma/enums';
import { DocumentsService } from './documents.service';

const TENANT_ID = '11111111-1111-1111-1111-111111111111';
const SOURCE_KEY = '22222222-2222-2222-2222-222222222222';

interface MockDocumentRow {
  id: string;
  tenantId: string;
  contactId: string | null;
  caseId: string | null;
  title: string;
  documentType: string;
  storageUrl: string | null;
  status: DocumentStatus;
  knowledgeScope: KnowledgeScope;
  sourceKey: string;
  version: number;
  isCurrent: boolean;
  validFrom: Date;
  validUntil: Date | null;
  contentHash: string | null;
  embeddingModel: string;
  chunkingVersion: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
  _count: { chunks: number };
}

interface MockCreateArguments {
  data: Partial<MockDocumentRow>;
}

function documentRow(
  overrides: Partial<MockDocumentRow> = {},
): MockDocumentRow {
  return {
    id: '33333333-3333-3333-3333-333333333333',
    tenantId: TENANT_ID,
    contactId: null,
    caseId: null,
    title: 'FAQ da clínica',
    documentType: 'txt',
    storageUrl: null,
    status: DocumentStatus.PENDING,
    knowledgeScope: KnowledgeScope.ADMINISTRATIVE,
    sourceKey: SOURCE_KEY,
    version: 1,
    isCurrent: true,
    validFrom: new Date('2026-07-30T12:00:00.000Z'),
    validUntil: null,
    contentHash: null,
    embeddingModel: 'text-embedding-3-small',
    chunkingVersion: 'semantic-512-v2',
    metadata: { sizeKb: 0, uploadedBy: 'Test User' },
    createdAt: new Date('2026-07-30T12:00:00.000Z'),
    updatedAt: new Date('2026-07-30T12:00:00.000Z'),
    _count: { chunks: 0 },
    ...overrides,
  };
}

function makeService(
  options: {
    vertical?: string;
    latestVersion?: number | null;
  } = {},
) {
  const createdData: Array<Partial<MockDocumentRow>> = [];
  const document = {
    findMany: jest.fn().mockResolvedValue([]),
    findFirst: jest
      .fn()
      .mockResolvedValue(
        options.latestVersion == null
          ? null
          : { version: options.latestVersion },
      ),
    create: jest
      .fn<(args: MockCreateArguments) => Promise<MockDocumentRow>>()
      .mockImplementation(({ data }: MockCreateArguments) => {
        createdData.push(data);
        return Promise.resolve(
          documentRow({
            ...data,
            sourceKey: data.sourceKey ?? SOURCE_KEY,
            validUntil: data.validUntil ?? null,
          }),
        );
      }),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const prisma = {
    tenant: {
      findUnique: jest.fn().mockResolvedValue({
        vertical: options.vertical ?? 'HEALTHCARE',
      }),
    },
    document,
    $transaction: jest.fn(
      (callback: (tx: { document: typeof document }) => unknown) =>
        Promise.resolve(callback({ document })),
    ),
  };
  const storage = { saveFile: jest.fn() };
  const aiService = { indexDocument: jest.fn() };
  const service = new DocumentsService(
    prisma as never,
    storage as never,
    aiService as never,
  );
  return { service, prisma, document, createdData };
}

describe('DocumentsService RAG governance', () => {
  it('defaults an unbound healthcare document to administrative scope', async () => {
    const { service, document, createdData } = makeService();

    const result = await service.create(
      TENANT_ID,
      { title: 'FAQ', documentType: 'txt' },
      'Test User',
    );

    expect(document.create).toHaveBeenCalledTimes(1);
    const [createData] = createdData;
    expect(createData.knowledgeScope).toBe(KnowledgeScope.ADMINISTRATIVE);
    expect(createData.version).toBe(1);
    expect(createData.isCurrent).toBe(true);
    expect(result.knowledgeScope).toBe(KnowledgeScope.ADMINISTRATIVE);
    expect(result.version).toBe(1);
  });

  it('defaults a contact-bound document to clinical scope', async () => {
    const { service, document, createdData } = makeService();
    const contactId = '44444444-4444-4444-4444-444444444444';

    await service.create(
      TENANT_ID,
      { title: 'Laudo', documentType: 'pdf', contactId },
      'Test User',
    );

    expect(document.create).toHaveBeenCalledTimes(1);
    const [createData] = createdData;
    expect(createData.contactId).toBe(contactId);
    expect(createData.knowledgeScope).toBe(KnowledgeScope.CLINICAL);
  });

  it('rejects administrative knowledge linked to a patient', async () => {
    const { service, document } = makeService();

    await expect(
      service.create(
        TENANT_ID,
        {
          title: 'Documento indevido',
          documentType: 'pdf',
          contactId: '44444444-4444-4444-4444-444444444444',
          knowledgeScope: KnowledgeScope.ADMINISTRATIVE,
        },
        'Test User',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(document.create).not.toHaveBeenCalled();
  });

  it('creates the next immutable version and retires the previous one', async () => {
    const { service, document, createdData } = makeService({
      latestVersion: 3,
    });

    const result = await service.create(
      TENANT_ID,
      {
        title: 'FAQ atualizada',
        documentType: 'txt',
        sourceKey: SOURCE_KEY,
      },
      'Test User',
    );

    expect(document.updateMany).toHaveBeenCalledWith({
      where: { tenantId: TENANT_ID, sourceKey: SOURCE_KEY, isCurrent: true },
      data: { isCurrent: false },
    });
    expect(document.create).toHaveBeenCalledTimes(1);
    const [createData] = createdData;
    expect(createData.sourceKey).toBe(SOURCE_KEY);
    expect(createData.version).toBe(4);
    expect(createData.isCurrent).toBe(true);
    expect(result.version).toBe(4);
  });

  it('rejects an inverted validity interval before opening a transaction', async () => {
    const { service, prisma, document } = makeService();

    await expect(
      service.create(
        TENANT_ID,
        {
          title: 'FAQ',
          documentType: 'txt',
          validFrom: '2026-08-02T00:00:00.000Z',
          validUntil: '2026-08-01T00:00:00.000Z',
        },
        'Test User',
      ),
    ).rejects.toThrow('INVALID_VALIDITY_WINDOW');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(document.create).not.toHaveBeenCalled();
  });

  it('lists only current document versions', async () => {
    const { service, document } = makeService();

    await service.findAll(TENANT_ID);

    expect(document.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: TENANT_ID, isCurrent: true },
      }),
    );
  });
});
