import {
  Body,
  Controller,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  JwtAuthGuard,
  type AuthenticatedRequest,
} from '../auth/jwt-auth.guard';
import { SunatDirectService } from './sunat-direct.service';
import type { SunatDocTypeCode } from './sunat-direct.types';

@Controller('sunat/direct')
@UseGuards(JwtAuthGuard)
export class SunatDirectController {
  constructor(private readonly sunatDirectService: SunatDirectService) {}

  @Post('preview-xml')
  async previewXml(
    @Body() body: Record<string, any>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    return this.handlePreview(body, req, res);
  }

  @Post('send')
  async send(
    @Body() body: Record<string, any>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    return this.handleSend(body, req, res);
  }

  @Post('factura')
  async factura(
    @Body() body: Record<string, any>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    return this.handleSend(body, req, res, '01');
  }

  @Post('boleta')
  async boleta(
    @Body() body: Record<string, any>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    return this.handleSend(body, req, res, '03');
  }

  @Post('nota-credito')
  async notaCredito(
    @Body() body: Record<string, any>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    return this.handleSend(body, req, res, '07');
  }

  @Post('nota-debito')
  async notaDebito(
    @Body() body: Record<string, any>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ) {
    return this.handleSend(body, req, res, '08');
  }

  private async handlePreview(
    body: Record<string, any>,
    req: AuthenticatedRequest,
    res: Response,
  ) {
    try {
      const result = await this.sunatDirectService.previewXml(body, req.user);
      return res.status(200).json(result);
    } catch (error: any) {
      const status = error?.getStatus?.() || error?.statusCode || error?.status || 500;
      return res.status(status).json({
        success: false,
        flow: 'sunat_direct',
        message: error?.message || 'Error generando vista previa XML UBL 2.1',
        ...(error?.details ? { details: error.details } : {}),
      });
    }
  }

  private async handleSend(
    body: Record<string, any>,
    req: AuthenticatedRequest,
    res: Response,
    forcedDocType?: SunatDocTypeCode,
  ) {
    try {
      const result = await this.sunatDirectService.sendDocument(
        body,
        req.user,
        forcedDocType,
      );
      return res.status(200).json(result);
    } catch (error: any) {
      const status = error?.getStatus?.() || error?.statusCode || error?.status || 500;
      return res.status(status).json({
        success: false,
        flow: 'sunat_direct',
        message: error?.message || 'Error enviando comprobante directamente a SUNAT',
        ...(error?.sunatCode ? { sunatCode: error.sunatCode } : {}),
        ...(error?.details ? { details: error.details } : {}),
        ...(error?.sentSoap ? { xmlRequest: error.sentSoap } : {}),
      });
    }
  }
}
