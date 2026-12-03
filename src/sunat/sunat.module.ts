import { Module } from '@nestjs/common';
import { SunatController } from './sunat.controller';
import { SunatDirectController } from './sunat-direct.controller';
import { SunatDirectService } from './sunat-direct.service';
import { SunatUblBuilderService } from './sunat-ubl-builder.service';
import { SunatSoapService } from './sunat-soap.service';
import { ApisPeruModule } from '../apisperu/apisperu.module';
import { TenantDatabaseModule } from '../tenant-database/tenant-database.module';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [ApisPeruModule, TenantDatabaseModule, AuthModule],
  controllers: [SunatController, SunatDirectController],
  providers: [SunatDirectService, SunatUblBuilderService, SunatSoapService],
  exports: [SunatDirectService, SunatUblBuilderService, SunatSoapService],
})
export class SunatModule {}
