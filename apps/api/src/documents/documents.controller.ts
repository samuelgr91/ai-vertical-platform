import {
  Body,
  Controller,
  Get,
  Param,
  ParseFilePipeBuilder,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtPayload } from '../auth/strategies/jwt.strategy';
import {
  CreateDocumentDto,
  UploadDocumentOptionsDto,
} from './dto/create-document.dto';
import { DocumentsService } from './documents.service';

const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB

@ApiTags('Documents')
@ApiBearerAuth()
@Controller('documents')
export class DocumentsController {
  constructor(private readonly documentsService: DocumentsService) {}

  @Get()
  findAll(@CurrentUser() user: JwtPayload) {
    return this.documentsService.findAll(user.tenantId);
  }

  @Post('upload')
  @UseInterceptors(FileInterceptor('file', { storage: undefined }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: { type: 'string', format: 'binary' },
        contactId: { type: 'string' },
        caseId: { type: 'string' },
        knowledgeScope: {
          type: 'string',
          enum: ['ADMINISTRATIVE', 'CLINICAL', 'EDUCATIONAL'],
        },
        sourceKey: { type: 'string', format: 'uuid' },
        validFrom: { type: 'string', format: 'date-time' },
        validUntil: { type: 'string', format: 'date-time' },
      },
      required: ['file'],
    },
  })
  uploadFile(
    @CurrentUser() user: JwtPayload,
    @UploadedFile(
      new ParseFilePipeBuilder()
        .addMaxSizeValidator({ maxSize: MAX_FILE_SIZE_BYTES })
        .build({ fileIsRequired: true }),
    )
    file: Express.Multer.File,
    @Query() options: UploadDocumentOptionsDto,
  ) {
    return this.documentsService.createFromUpload(
      user.tenantId,
      file,
      user.name,
      options,
    );
  }

  @Get(':id')
  findOne(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.documentsService.findOne(user.tenantId, id);
  }

  @Post()
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateDocumentDto) {
    return this.documentsService.create(user.tenantId, dto, user.name);
  }
}
