import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool, QueryResultRow } from 'pg';

@Injectable()
export class CpeDatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CpeDatabaseService.name);
  private readonly pool: Pool;

  constructor(private readonly configService: ConfigService) {
    const connectionString = this.configService.get<string>('CPE_DATABASE_URL');

    this.pool = connectionString
      ? new Pool({
          connectionString,
          max: 10,
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 5_000,
        })
      : new Pool({
          host:
            this.configService.get<string>('CPE_DB_HOST') ||
            this.configService.get<string>('AUTH_DB_HOST') ||
            '169.58.105.101',
          port: Number(
            this.configService.get<string>('CPE_DB_PORT') ||
              this.configService.get<string>('AUTH_DB_PORT') ||
              5432,
          ),
          user:
            this.configService.get<string>('CPE_DB_USER') ||
            this.configService.get<string>('AUTH_DB_USER') ||
            'postgres',
          password:
            this.configService.get<string>('CPE_DB_PASSWORD') ||
            this.configService.get<string>('AUTH_DB_PASSWORD') ||
            'linksoft2026',
          database: this.configService.get<string>('CPE_DB_NAME') || 's7_cpe',
          max: 10,
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 5_000,
        });
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.pool.query('SELECT 1');
      this.logger.log('Conexión establecida con la base de datos CPE (s7_cpe)');
    } catch (error) {
      this.logger.warn(
        `No se pudo conectar aún a la base CPE (s7_cpe). Asegúrate de crearla y ejecutar cpe_schema.sql. Detalle: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    parameters: unknown[] = [],
  ): Promise<T[]> {
    const result = await this.pool.query<T>(sql, parameters);
    return result.rows;
  }
}
