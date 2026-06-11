import { Controller, Get, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { SharedDocumentsService } from './shared-documents.service';

@ApiTags('SharedDocuments')
@ApiBearerAuth()
@Controller('shared-documents')
export class SharedDocumentsController {
  constructor(private readonly sharedDocumentsService: SharedDocumentsService) {}

  @Get()
  list() {
    return this.sharedDocumentsService.list();
  }

  @Post('index/:id')
  triggerIndex(@Param('id') id: string) {
    return this.sharedDocumentsService.triggerIndex(id);
  }
}
