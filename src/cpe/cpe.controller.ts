import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import {
  CpeAuthGuard,
  type CpeAuthenticatedRequest,
} from './cpe-auth.guard';
import { CpeService } from './cpe.service';
import { CreateApiClientDto } from './dto/create-api-client.dto';
import { RegisterIssuerDto } from './dto/register-issuer.dto';
import { EmitCpeDto } from './dto/emit-cpe.dto';

@Controller('cpe')
export class CpeController {
  constructor(private readonly cpeService: CpeService) {}

  /** Crear un nuevo cliente API y generar su x-api-key (requiere JWT de administrador) */
  @Post('clients')
  @UseGuards(JwtAuthGuard)
  createClient(@Body() dto: CreateApiClientDto) {
    return this.cpeService.createApiClient(dto.name);
  }

  /** Registrar o actualizar un emisor (RUC + datos fiscales + SOL + certificado .pfx) */
  @Post('issuers')
  @UseGuards(CpeAuthGuard)
  registerIssuer(
    @Body() dto: RegisterIssuerDto,
    @Req() req: CpeAuthenticatedRequest,
  ) {
    return this.cpeService.registerIssuer(req.cpeClient.clientId, dto);
  }

  /** Listar emisores registrados del cliente */
  @Get('issuers')
  @UseGuards(CpeAuthGuard)
  listIssuers(@Req() req: CpeAuthenticatedRequest) {
    return this.cpeService.listIssuers(req.cpeClient.clientId);
  }

  /** Emitir comprobante electrónico (01, 03, 07, 08) usando el estándar JSON */
  @Post('emit')
  @UseGuards(CpeAuthGuard)
  async emit(
    @Body() dto: EmitCpeDto,
    @Req() req: CpeAuthenticatedRequest,
    @Res() res: Response,
  ) {
    try {
      const result = await this.cpeService.emitDocument(
        req.cpeClient.clientId,
        dto,
      );
      return res.status(200).json(result);
    } catch (error: any) {
      const status =
        error?.getStatus?.() || error?.statusCode || error?.status || 500;
      return res.status(status).json({
        success: false,
        flow: 'cpe_standard',
        message: error?.message || 'Error procesando comprobante CPE',
        ...(error?.sunatCode ? { sunatCode: error.sunatCode } : {}),
        ...(error?.details ? { details: error.details } : {}),
        ...(error?.sentSoap ? { xmlRequest: error.sentSoap } : {}),
      });
    }
  }

  /** Listar comprobantes emitidos */
  @Get('documents')
  @UseGuards(CpeAuthGuard)
  listDocuments(
    @Req() req: CpeAuthenticatedRequest,
    @Query('ruc') ruc?: string,
    @Query('limit') limit?: string,
  ) {
    return this.cpeService.listDocuments(
      req.cpeClient.clientId,
      ruc,
      limit ? Number(limit) : 50,
    );
  }

  /** Consultar un comprobante por UUID (incluye xml_request y xml_response almacenados en BD) */
  @Get('documents/:id')
  @UseGuards(CpeAuthGuard)
  getDocument(
    @Param('id') id: string,
    @Req() req: CpeAuthenticatedRequest,
  ) {
    return this.cpeService.getDocument(req.cpeClient.clientId, id);
  }
}
