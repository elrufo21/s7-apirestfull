import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { SunatModule } from '../sunat/sunat.module';
import { CpeController } from './cpe.controller';
import { CpeService } from './cpe.service';
import { CpeAuthGuard } from './cpe-auth.guard';

@Module({
  imports: [AuthModule, SunatModule],
  controllers: [CpeController],
  providers: [CpeService, CpeAuthGuard],
  exports: [CpeService],
})
export class CpeModule {}
