import { Global, Module } from '@nestjs/common';
import { CpeDatabaseService } from './cpe-database.service';

@Global()
@Module({
  providers: [CpeDatabaseService],
  exports: [CpeDatabaseService],
})
export class CpeDatabaseModule {}
