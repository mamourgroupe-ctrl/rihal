import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DatabaseModule } from '../database/database.module';
import { DOCUMENT_STORAGE_PROVIDER } from './document-storage';
import { DocumentsController } from './documents.controller';
import { DocumentsService } from './documents.service';
import { GroupsService } from './groups.service';
import { InvoicesService } from './invoices.service';
import { createConfiguredObjectStorageProvider } from './object-storage.config';
import { PilgrimsService } from './pilgrims.service';

@Module({
  imports: [DatabaseModule],
  controllers: [DocumentsController],
  providers: [
    PilgrimsService,
    GroupsService,
    DocumentsService,
    InvoicesService,
    {
      provide: DOCUMENT_STORAGE_PROVIDER,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        createConfiguredObjectStorageProvider(
          (key) => config.get<string | number>(key),
          config.get<string>('NODE_ENV'),
        ),
    },
  ],
  exports: [PilgrimsService, GroupsService, DocumentsService, InvoicesService],
})
export class DomainModule {}
