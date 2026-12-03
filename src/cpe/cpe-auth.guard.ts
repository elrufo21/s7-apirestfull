import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import crypto from 'node:crypto';
import type { Request } from 'express';
import { CpeDatabaseService } from '../cpe-database/cpe-database.service';
import type { JwtPayload } from '../auth/jwt-auth.guard';

export interface CpeClientContext {
  clientId: number;
  clientName: string;
  authType: 'api_key' | 'jwt';
  jwtUser?: JwtPayload;
}

export interface CpeAuthenticatedRequest extends Request {
  cpeClient: CpeClientContext;
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey.trim()).digest('hex');
}

@Injectable()
export class CpeAuthGuard implements CanActivate {
  constructor(
    private readonly cpeDb: CpeDatabaseService,
    private readonly jwtService: JwtService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<CpeAuthenticatedRequest>();
    const rawApiKey = String(request.headers['x-api-key'] || '').trim();

    if (rawApiKey) {
      const keyHash = hashApiKey(rawApiKey);
      const rows = await this.cpeDb.query<{
        client_id: number;
        name: string;
        is_active: boolean;
      }>(
        `SELECT client_id, name, is_active FROM cpe_api_clients WHERE api_key_hash = $1 LIMIT 1`,
        [keyHash],
      );

      const client = rows[0];
      if (!client || !client.is_active) {
        throw new UnauthorizedException('API Key inválida o inactiva');
      }

      request.cpeClient = {
        clientId: Number(client.client_id),
        clientName: client.name,
        authType: 'api_key',
      };
      return true;
    }

    const authHeader = String(request.headers.authorization || '').trim();
    const [type, token] = authHeader.split(' ');
    if (type === 'Bearer' && token) {
      try {
        const jwtUser = await this.jwtService.verifyAsync<JwtPayload>(token);
        const erpClientName = `S7 ERP (${jwtUser.database || 'default'} - group ${jwtUser.groupId})`;
        const syntheticHash = hashApiKey(`erp-jwt:${jwtUser.database}:${jwtUser.groupId}`);

        const existing = await this.cpeDb.query<{ client_id: number; name: string }>(
          `SELECT client_id, name FROM cpe_api_clients WHERE api_key_hash = $1 LIMIT 1`,
          [syntheticHash],
        );

        let clientId: number;
        let clientName: string;

        if (existing[0]) {
          clientId = Number(existing[0].client_id);
          clientName = existing[0].name;
        } else {
          const inserted = await this.cpeDb.query<{ client_id: number; name: string }>(
            `INSERT INTO cpe_api_clients (name, api_key_prefix, api_key_hash, is_active)
             VALUES ($1, 'jwt_erp', $2, true)
             ON CONFLICT (api_key_hash) DO UPDATE SET name = EXCLUDED.name
             RETURNING client_id, name`,
            [erpClientName, syntheticHash],
          );
          clientId = Number(inserted[0].client_id);
          clientName = inserted[0].name;
        }

        request.cpeClient = {
          clientId,
          clientName,
          authType: 'jwt',
          jwtUser,
        };
        return true;
      } catch {
        throw new UnauthorizedException('Token JWT inválido o expirado');
      }
    }

    throw new UnauthorizedException(
      'Autenticación requerida: envía el header x-api-key o Authorization: Bearer <token>',
    );
  }
}
