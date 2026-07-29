import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import * as path from 'node:path';
import { DocumentStatus } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { AiServiceService } from '../ai-service/ai-service.service';
import { safeErrorSummary } from '../common/security/safe-error';
import { CreateDocumentDto } from './dto/create-document.dto';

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
      where: { tenantId },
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
    const doc = await this.prisma.document.create({
      data: {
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
      },
      include: { _count: { select: { chunks: true } } },
    });
    return this.toResponse(doc);
  }

  async createFromUpload(
    tenantId: string,
    file: Express.Multer.File,
    uploadedBy: string,
    extra: { contactId?: string; caseId?: string },
  ) {
    const { publicUrl, storagePath } = await this.storage.saveFile(
      file,
      tenantId,
    );
    const ext =
      path.extname(file.originalname).replace('.', '').toUpperCase() ||
      'DOCUMENTO';
    const sizeKb = Math.round(file.size / 1024);

    const doc = await this.prisma.document.create({
      data: {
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
      },
      include: { _count: { select: { chunks: true } } },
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

  private toResponse(doc: {
    id: string;
    title: string;
    documentType: string;
    status: DocumentStatus;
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
      uploadedBy: (meta.uploadedBy as string) ?? '',
      uploadedAt: doc.createdAt.toISOString(),
    };
  }
}
