import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import * as path from 'node:path';
import { Prisma } from '../generated/prisma/client';
import {
  DocumentStatus,
  KnowledgeScope,
  TenantVertical,
} from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { AiServiceService } from '../ai-service/ai-service.service';
import { safeErrorSummary } from '../common/security/safe-error';
import {
  CreateDocumentDto,
  DocumentGovernanceDto,
  UploadDocumentOptionsDto,
} from './dto/create-document.dto';

const STATUS_MAP: Record<DocumentStatus, 'processing' | 'indexed' | 'failed'> =
  {
    PENDING: 'processing',
    PROCESSING: 'processing',
    PROCESSED: 'indexed',
    FAILED: 'failed',
    ARCHIVED: 'indexed',
  };

@Injectable()
export class DocumentsService {
  private readonly logger = new Logger(DocumentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly aiService: AiServiceService,
  ) {}

  async findAll(tenantId: string) {
    const docs = await this.prisma.document.findMany({
      where: { tenantId, isCurrent: true },
      include: { _count: { select: { chunks: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return docs.map((doc) => this.toResponse(doc));
  }

  async findOne(tenantId: string, id: string) {
    const doc = await this.prisma.document.findFirst({
      where: { id, tenantId },
      include: { _count: { select: { chunks: true } } },
    });
    if (!doc) throw new NotFoundException('Documento não encontrado');
    return this.toResponse(doc);
  }

  async create(tenantId: string, dto: CreateDocumentDto, uploadedBy: string) {
    const governance = await this.resolveGovernance(
      tenantId,
      dto,
      dto.contactId,
      dto.caseId,
    );
    const doc = await this.createVersion({
      tenantId,
      title: dto.title,
      documentType: dto.documentType,
      contactId: dto.contactId,
      caseId: dto.caseId,
      status: DocumentStatus.PENDING,
      metadata: {
        sizeKb: dto.sizeKb ?? 0,
        uploadedBy: dto.uploadedBy ?? uploadedBy,
      },
      ...governance,
    });
    return this.toResponse(doc);
  }

  async createFromUpload(
    tenantId: string,
    file: Express.Multer.File,
    uploadedBy: string,
    extra: UploadDocumentOptionsDto,
  ) {
    const { publicUrl, storagePath } = await this.storage.saveFile(
      file,
      tenantId,
    );
    const ext =
      path.extname(file.originalname).replace('.', '').toUpperCase() ||
      'DOCUMENTO';
    const sizeKb = Math.round(file.size / 1024);

    const governance = await this.resolveGovernance(
      tenantId,
      extra,
      extra.contactId,
      extra.caseId,
    );
    const doc = await this.createVersion({
      tenantId,
      title: file.originalname,
      documentType: ext,
      storageUrl: publicUrl,
      contactId: extra.contactId,
      caseId: extra.caseId,
      status: DocumentStatus.PROCESSING,
      metadata: {
        sizeKb,
        uploadedBy,
        storagePath,
        mimeType: file.mimetype,
      },
      ...governance,
    });

    // Fire-and-forget: index in the AI Service asynchronously
    this.aiService
      .indexDocument(doc.id, tenantId, file)
      .then((result) => {
        this.logger.log(`Indexed ${doc.id}: ${result.chunks} chunks`);
      })
      .catch((err: unknown) => {
        this.logger.error(
          `Failed to index document ${doc.id}: ${safeErrorSummary(err)}`,
        );
        this.prisma.document
          .update({
            where: { id: doc.id },
            data: { status: DocumentStatus.FAILED },
          })
          .catch(() => void 0);
      });

    return this.toResponse(doc);
  }

  private async resolveGovernance(
    tenantId: string,
    input: DocumentGovernanceDto,
    contactId?: string,
    caseId?: string,
  ) {
    let knowledgeScope = input.knowledgeScope;
    if (!knowledgeScope) {
      if (contactId || caseId) {
        knowledgeScope = KnowledgeScope.CLINICAL;
      } else {
        const tenant = await this.prisma.tenant.findUnique({
          where: { id: tenantId },
          select: { vertical: true },
        });
        knowledgeScope =
          tenant?.vertical === TenantVertical.EDUCATION
            ? KnowledgeScope.EDUCATIONAL
            : KnowledgeScope.ADMINISTRATIVE;
      }
    }
    if (
      knowledgeScope === KnowledgeScope.ADMINISTRATIVE &&
      (contactId || caseId)
    ) {
      throw new BadRequestException(
        'INVALID_KNOWLEDGE_SCOPE: administrative sources cannot be linked to a contact or case',
      );
    }

    const validFrom = input.validFrom ? new Date(input.validFrom) : new Date();
    const validUntil = input.validUntil
      ? new Date(input.validUntil)
      : undefined;
    if (validUntil && validUntil <= validFrom) {
      throw new BadRequestException(
        'INVALID_VALIDITY_WINDOW: validUntil must be later than validFrom',
      );
    }

    return {
      knowledgeScope,
      sourceKey: input.sourceKey,
      validFrom,
      validUntil,
    };
  }

  private async createVersion(
    data: Omit<Prisma.DocumentCreateManyInput, 'version' | 'isCurrent'>,
  ) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        let version = 1;
        if (data.sourceKey) {
          const latest = await tx.document.findFirst({
            where: {
              tenantId: data.tenantId,
              sourceKey: data.sourceKey,
            },
            orderBy: { version: 'desc' },
            select: { version: true },
          });
          version = (latest?.version ?? 0) + 1;
          await tx.document.updateMany({
            where: {
              tenantId: data.tenantId,
              sourceKey: data.sourceKey,
              isCurrent: true,
            },
            data: { isCurrent: false },
          });
        }

        return tx.document.create({
          data: {
            ...data,
            version,
            isCurrent: true,
          },
          include: { _count: { select: { chunks: true } } },
        });
      });
    } catch (error: unknown) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'DOCUMENT_VERSION_CONFLICT: retry from the current source version',
        );
      }
      throw error;
    }
  }

  private toResponse(doc: {
    id: string;
    title: string;
    documentType: string;
    status: DocumentStatus;
    knowledgeScope: KnowledgeScope;
    sourceKey: string;
    version: number;
    isCurrent: boolean;
    validFrom: Date;
    validUntil: Date | null;
    embeddingModel: string;
    chunkingVersion: string;
    metadata: unknown;
    createdAt: Date;
    _count: { chunks: number };
  }) {
    const meta = (doc.metadata ?? {}) as Record<string, unknown>;
    return {
      id: doc.id,
      title: doc.title,
      type: doc.documentType,
      sizeKb: (meta.sizeKb as number) ?? 0,
      status: STATUS_MAP[doc.status] ?? 'processing',
      chunks: doc._count.chunks,
      knowledgeScope: doc.knowledgeScope,
      sourceKey: doc.sourceKey,
      version: doc.version,
      isCurrent: doc.isCurrent,
      validFrom: doc.validFrom.toISOString(),
      validUntil: doc.validUntil?.toISOString() ?? null,
      embeddingModel: doc.embeddingModel,
      chunkingVersion: doc.chunkingVersion,
      uploadedBy: (meta.uploadedBy as string) ?? '',
      uploadedAt: doc.createdAt.toISOString(),
    };
  }
}
