import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import AdmZip from 'adm-zip';
import { XmlSignature } from '@supernova-team/xml-sunat';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CpeDatabaseService } from '../cpe-database/cpe-database.service';
import { SunatUblBuilderService } from '../sunat/sunat-ubl-builder.service';
import { SunatSoapService } from '../sunat/sunat-soap.service';
import type {
  SunatDocTypeCode,
  SunatDocumentData,
  SunatEmisorData,
  SunatItemData,
  SunatPaymentTerm,
  SunatReferenceDoc,
  SunatTaxSubtotal,
} from '../sunat/sunat-direct.types';
import { hashApiKey } from './cpe-auth.guard';
import { RegisterIssuerDto } from './dto/register-issuer.dto';
import { EmitCpeDto } from './dto/emit-cpe.dto';

const TAX_SCHEME_MAP: Record<
  string,
  { id: string; name: string; taxTypeCode: string }
> = {
  '1000': { id: '1000', name: 'IGV', taxTypeCode: 'VAT' },
  '9997': { id: '9997', name: 'EXO', taxTypeCode: 'VAT' },
  '9998': { id: '9998', name: 'INA', taxTypeCode: 'FRE' },
  '9995': { id: '9995', name: 'EXP', taxTypeCode: 'FRE' },
  '9996': { id: '9996', name: 'GRA', taxTypeCode: 'FRE' },
  '2000': { id: '2000', name: 'ISC', taxTypeCode: 'EXC' },
  '7152': { id: '7152', name: 'ICBPER', taxTypeCode: 'OTH' },
};

function round2(n: number): number {
  return Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
}

function round4(n: number): number {
  return Math.round((Number(n || 0) + Number.EPSILON) * 10000) / 10000;
}

function getTaxCategoryFromTipAfe(tipAfe: string): string {
  if (tipAfe === '10') return 'S';
  if (tipAfe === '20') return 'E';
  if (tipAfe === '30') return 'O';
  if (tipAfe === '40') return 'G';
  if (['11', '12', '13', '14', '15', '16', '21', '31', '32', '33', '34', '35', '36', '37'].includes(tipAfe)) {
    return 'Z';
  }
  return 'S';
}

function getTaxSchemeIdFromTipAfe(tipAfe: string): string {
  if (tipAfe === '10') return '1000';
  if (tipAfe === '20') return '9997';
  if (tipAfe === '30') return '9998';
  if (tipAfe === '40') return '9995';
  if (['11', '12', '13', '14', '15', '16', '21', '31', '32', '33', '34', '35', '36', '37'].includes(tipAfe)) {
    return '9996';
  }
  return '1000';
}

function decodeBase64Pfx(value: string): Buffer {
  const clean = String(value || '').trim();
  const raw = clean.match(/^data:.*;base64,(.+)$/i)?.[1] || clean;
  const buffer = Buffer.from(raw.replace(/\s+/g, ''), 'base64');
  if (!buffer.length) {
    throw new BadRequestException('El certificado digital Base64 está vacío o es inválido.');
  }
  return buffer;
}

function extractDigestValue(signedXml: string): string | null {
  const match = signedXml.match(/<(?:ds:)?DigestValue>([^<]+)<\/(?:ds:)?DigestValue>/i);
  return match?.[1]?.trim() || null;
}

@Injectable()
export class CpeService {
  private readonly logger = new Logger(CpeService.name);

  constructor(
    private readonly cpeDb: CpeDatabaseService,
    private readonly ublBuilder: SunatUblBuilderService,
    private readonly soapService: SunatSoapService,
  ) {}

  async createApiClient(name: string) {
    const rawKey = `s7cpe_${crypto.randomBytes(24).toString('hex')}`;
    const prefix = rawKey.slice(0, 14);
    const keyHash = hashApiKey(rawKey);

    const rows = await this.cpeDb.query<{
      client_id: number;
      name: string;
      api_key_prefix: string;
      created_at: Date;
    }>(
      `INSERT INTO cpe_api_clients (name, api_key_prefix, api_key_hash, is_active)
       VALUES ($1, $2, $3, true)
       RETURNING client_id, name, api_key_prefix, created_at`,
      [name.trim(), prefix, keyHash],
    );

    return {
      success: true,
      client: rows[0],
      apiKey: rawKey,
      warning: 'Guarda esta apiKey en un lugar seguro; no se volverá a mostrar completa.',
    };
  }

  async registerIssuer(clientId: number, dto: RegisterIssuerDto) {
    decodeBase64Pfx(dto.certificateBase64);

    const rows = await this.cpeDb.query<{
      issuer_id: number;
      ruc: string;
      razon_social: string;
      nombre_comercial: string | null;
      environment: string;
      is_active: boolean;
      created_at: Date;
      updated_at: Date;
    }>(
      `INSERT INTO cpe_issuers (
         client_id, ruc, razon_social, nombre_comercial,
         ubigeo, departamento, provincia, distrito, direccion, codigo_pais, cod_local,
         environment, sol_user, sol_password, certificate_base64, certificate_password
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (client_id, ruc) DO UPDATE SET
         razon_social = EXCLUDED.razon_social,
         nombre_comercial = EXCLUDED.nombre_comercial,
         ubigeo = EXCLUDED.ubigeo,
         departamento = EXCLUDED.departamento,
         provincia = EXCLUDED.provincia,
         distrito = EXCLUDED.distrito,
         direccion = EXCLUDED.direccion,
         codigo_pais = EXCLUDED.codigo_pais,
         cod_local = EXCLUDED.cod_local,
         environment = EXCLUDED.environment,
         sol_user = EXCLUDED.sol_user,
         sol_password = EXCLUDED.sol_password,
         certificate_base64 = EXCLUDED.certificate_base64,
         certificate_password = EXCLUDED.certificate_password,
         is_active = true,
         updated_at = NOW()
       RETURNING issuer_id, ruc, razon_social, nombre_comercial, environment, is_active, created_at, updated_at`,
      [
        clientId,
        dto.ruc.trim(),
        dto.razonSocial.trim(),
        (dto.nombreComercial || dto.razonSocial).trim(),
        (dto.address.ubigeo || dto.address.ubigueo)?.trim() || null,
        dto.address.departamento?.trim() || null,
        dto.address.provincia?.trim() || null,
        dto.address.distrito?.trim() || null,
        dto.address.direccion.trim(),
        (dto.address.codigoPais || 'PE').trim().toUpperCase(),
        (dto.address.codLocal || '0000').trim(),
        dto.environment || 'beta',
        dto.solUser.trim(),
        dto.solPassword.trim(),
        dto.certificateBase64.trim(),
        dto.certificatePassword.trim(),
      ],
    );

    return {
      success: true,
      issuer: rows[0],
    };
  }

  async listIssuers(clientId: number) {
    const rows = await this.cpeDb.query(
      `SELECT issuer_id, ruc, razon_social, nombre_comercial, ubigeo, departamento,
              provincia, distrito, direccion, codigo_pais, cod_local, environment,
              sol_user, is_active, created_at, updated_at
       FROM cpe_issuers
       WHERE client_id = $1
       ORDER BY issuer_id DESC`,
      [clientId],
    );
    return { success: true, issuers: rows };
  }

  async emitDocument(clientId: number, rawInput: EmitCpeDto | Record<string, any>) {
    const dto = this.normalizeToEmitDto(rawInput || {});
    const { emisor, issuerId } = await this.resolveEmisor(clientId, dto);
    const environment: 'beta' | 'production' = emisor.testEnv ? 'beta' : 'production';
    const docData = this.buildDocumentData(emisor, dto);
    const nombre = `${emisor.ruc}-${docData.docTypeCode}-${docData.documentId}`;

    // Verificar si ya existe un comprobante con la misma clave única
    const existingRows = await this.cpeDb.query<{
      document_id: string;
      status: string;
    }>(
      `SELECT document_id, status
       FROM cpe_documents
       WHERE issuer_ruc = $1 AND doc_type = $2 AND serie = $3 AND correlativo = $4 AND environment = $5
       LIMIT 1`,
      [emisor.ruc, docData.docTypeCode, docData.serie, docData.correlativo, environment],
    );

    if (
      existingRows[0] &&
      (existingRows[0].status === 'ACCEPTED' || existingRows[0].status === 'ACCEPTED_WITH_OBS')
    ) {
      throw new ConflictException(
        `El comprobante ${docData.documentId} ya fue aceptado previamente por SUNAT (${environment}) con document_id=${existingRows[0].document_id}.`,
      );
    }

    const xmlUnsigned = this.ublBuilder.buildXml(docData);
    const xmlSigned = await this.signXml(
      xmlUnsigned,
      emisor.certificateBase64,
      emisor.certificatePassword,
    );
    const digestHash = extractDigestValue(xmlSigned);
    const zipBuffer = this.buildZipBuffer(nombre, xmlSigned);
    const zipBase64 = zipBuffer.toString('base64');

    const requestZipPath = this.saveZipToStorage(emisor.ruc, `request-${nombre}.zip`, zipBuffer);

    let documentId: string;
    if (existingRows[0]) {
      documentId = existingRows[0].document_id;
      await this.cpeDb.query(
        `UPDATE cpe_documents SET
           client_id = $2,
           issuer_id = $3,
           operation_type = $4,
           issue_date = $5,
           currency = $6,
           total_amount = $7,
           customer_doc_type = $8,
           customer_doc_number = $9,
           customer_name = $10,
           status = 'PENDING',
           hash = $11,
           xml_request = $12,
           request_zip_path = $13,
           request_payload = $14::jsonb
         WHERE document_id = $1`,
        [
          documentId,
          clientId,
          issuerId,
          docData.operationTypeCode,
          docData.issueDate,
          docData.currencyCode,
          docData.payableAmount,
          docData.cliente.docTypeCode,
          docData.cliente.docNumber,
          docData.cliente.razonSocial,
          digestHash,
          xmlSigned,
          requestZipPath,
          JSON.stringify(dto),
        ],
      );
    } else {
      const inserted = await this.cpeDb.query<{ document_id: string }>(
        `INSERT INTO cpe_documents (
           client_id, issuer_id, issuer_ruc, doc_type, operation_type,
           serie, correlativo, document_number, environment,
           issue_date, currency, total_amount,
           customer_doc_type, customer_doc_number, customer_name,
           status, hash, xml_request, request_zip_path, request_payload
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'PENDING',$16,$17,$18,$19::jsonb)
         RETURNING document_id`,
        [
          clientId,
          issuerId,
          emisor.ruc,
          docData.docTypeCode,
          docData.operationTypeCode,
          docData.serie,
          docData.correlativo,
          docData.documentId,
          environment,
          docData.issueDate,
          docData.currencyCode,
          docData.payableAmount,
          docData.cliente.docTypeCode,
          docData.cliente.docNumber,
          docData.cliente.razonSocial,
          digestHash,
          xmlSigned,
          requestZipPath,
          JSON.stringify(dto),
        ],
      );
      documentId = inserted[0].document_id;
    }

    try {
      const cdrBase64 = await this.soapService.sendBill({
        zipBase64,
        fileNameWithoutExt: nombre,
        ruc: emisor.ruc,
        solUser: emisor.solUser,
        solPassword: emisor.solPassword,
        testEnv: emisor.testEnv,
      });

      const cdrZipBuffer = Buffer.from(cdrBase64, 'base64');
      const cdrZipPath = this.saveZipToStorage(emisor.ruc, `response-${nombre}.zip`, cdrZipBuffer);
      const cdr = this.soapService.parseCdrZip(cdrBase64);

      const hasNotes = Array.isArray(cdr.notes) && cdr.notes.length > 0;
      const finalStatus =
        cdr.responseCode === '0'
          ? hasNotes
            ? 'ACCEPTED_WITH_OBS'
            : 'ACCEPTED'
          : 'REJECTED';

      await this.cpeDb.query(
        `UPDATE cpe_documents SET
           status = $2,
           sunat_code = $3,
           sunat_description = $4,
           sunat_notes = $5::jsonb,
           xml_response = $6,
           cdr_zip_path = $7,
           sent_at = NOW()
         WHERE document_id = $1`,
        [
          documentId,
          finalStatus,
          cdr.responseCode || null,
          cdr.description || null,
          JSON.stringify(cdr.notes || []),
          cdr.xmlContent || null,
          cdrZipPath,
        ],
      );

      await this.cpeDb.query(
        `INSERT INTO cpe_attempts (document_id, http_status, sunat_code, error_message)
         VALUES ($1, 200, $2, $3)`,
        [documentId, cdr.responseCode || '0', cdr.description || null],
      );

      return {
        success: finalStatus === 'ACCEPTED' || finalStatus === 'ACCEPTED_WITH_OBS',
        documentId,
        status: finalStatus,
        environment,
        nombre,
        hash: digestHash,
        xml: xmlSigned,
        zip: zipBase64,
        cdrBase64,
        cdr,
        uploadResult: {
          success: true,
          request: {
            path: requestZipPath,
            publicUrl: requestZipPath,
            name: `request-${nombre}.zip`,
            type: 'request',
          },
          response: {
            path: cdrZipPath,
            publicUrl: cdrZipPath,
            name: `response-${nombre}.zip`,
            type: 'response',
          },
        },
        toDb: {
          xml_request: xmlSigned,
          xml_response: cdr.xmlContent || '',
          code_sunat: cdr.responseCode || '0',
          description_sunat: cdr.description || '',
          date: cdr.date,
        },
      };
    } catch (error: any) {
      const httpStatus = error?.getStatus?.() || error?.status || 500;
      const sunatCode = error?.sunatCode ? String(error.sunatCode) : null;
      const errStatus = sunatCode ? 'REJECTED' : 'ERROR';

      await this.cpeDb.query(
        `UPDATE cpe_documents SET
           status = $2,
           sunat_code = $3,
           sunat_description = $4,
           sent_at = NOW()
         WHERE document_id = $1`,
        [documentId, errStatus, sunatCode, error?.message || 'Error enviando a SUNAT'],
      );

      await this.cpeDb.query(
        `INSERT INTO cpe_attempts (document_id, http_status, sunat_code, error_message)
         VALUES ($1, $2, $3, $4)`,
        [documentId, httpStatus, sunatCode, error?.message || 'Error enviando a SUNAT'],
      );

      throw error;
    }
  }

  async getDocument(clientId: number, documentId: string) {
    const rows = await this.cpeDb.query(
      `SELECT document_id, issuer_ruc, doc_type, operation_type, serie, correlativo,
              document_number, environment, issue_date, currency, total_amount,
              customer_doc_type, customer_doc_number, customer_name,
              status, sunat_code, sunat_description, sunat_notes, hash,
              xml_request, xml_response, request_zip_path, cdr_zip_path,
              created_at, sent_at
       FROM cpe_documents
       WHERE document_id = $1 AND client_id = $2
       LIMIT 1`,
      [documentId, clientId],
    );
    if (!rows[0]) {
      throw new NotFoundException(`No se encontró el comprobante ${documentId}`);
    }
    return { success: true, document: rows[0] };
  }

  async listDocuments(clientId: number, ruc?: string, limit = 50) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const rows = ruc
      ? await this.cpeDb.query(
          `SELECT document_id, issuer_ruc, doc_type, serie, correlativo, document_number,
                  environment, issue_date, currency, total_amount, customer_doc_number,
                  customer_name, status, sunat_code, sunat_description, hash, created_at, sent_at
           FROM cpe_documents
           WHERE client_id = $1 AND issuer_ruc = $2
           ORDER BY created_at DESC
           LIMIT $3`,
          [clientId, ruc.trim(), safeLimit],
        )
      : await this.cpeDb.query(
          `SELECT document_id, issuer_ruc, doc_type, serie, correlativo, document_number,
                  environment, issue_date, currency, total_amount, customer_doc_number,
                  customer_name, status, sunat_code, sunat_description, hash, created_at, sent_at
           FROM cpe_documents
           WHERE client_id = $1
           ORDER BY created_at DESC
           LIMIT $2`,
          [clientId, safeLimit],
        );

    return { success: true, documents: rows };
  }

  /**
   * Normaliza un payload en nomenclatura S7 (account_move + move_lines + partner + company)
   * o en nomenclatura estructurada (company + client + document + details) a EmitCpeDto.
   */
  private normalizeToEmitDto(raw: Record<string, any>): EmitCpeDto {
    // Si ya viene en formato estructurado con document + details
    if (raw.document && Array.isArray(raw.details)) {
      return raw as EmitCpeDto;
    }

    // Formato S7 (account_move)
    const ruc = String(
      raw.ruc || raw.company?.ruc || raw.company_vat || raw.emisor?.ruc || '',
    ).trim();

    const envRaw =
      raw.environment ||
      (raw.testEnv !== undefined ? (raw.testEnv ? 'beta' : 'production') : undefined);

    const company =
      raw.company ||
      (ruc && (raw.company_name || raw.emisor?.razonSocial)
        ? {
            ruc,
            razonSocial: String(raw.company_name || raw.emisor?.razonSocial || '').trim(),
            nombreComercial: String(
              raw.company_name || raw.emisor?.nombreComercial || raw.emisor?.razonSocial || '',
            ).trim(),
            address: {
              direccion: String(
                raw.company_address || raw.emisor?.direccion || 'PERU',
              ).trim(),
              codigoPais: 'PE',
            },
          }
        : undefined);

    const credentials =
      raw.credentials ||
      (raw.emisor?.usuario_emisor &&
      raw.emisor?.clave_emisor &&
      raw.emisor?.certificadoBase64 &&
      raw.emisor?.certPassword
        ? {
            solUser: String(raw.emisor.usuario_emisor).trim(),
            solPassword: String(raw.emisor.clave_emisor).trim(),
            certificateBase64: String(raw.emisor.certificadoBase64).trim(),
            certificatePassword: String(raw.emisor.certPassword).trim(),
          }
        : undefined);

    // Tipo de documento (01, 03, 07, 08)
    let tipoDoc: '01' | '03' | '07' | '08' = '01';
    const rawDocCode = String(raw.tipoDoc || raw.document_type_code || '').trim();
    if (rawDocCode === '01' || rawDocCode === '03' || rawDocCode === '07' || rawDocCode === '08') {
      tipoDoc = rawDocCode;
    } else if (raw.move_type === 'out_refund') {
      tipoDoc = '07';
    } else if (String(raw.serie || '').trim().toUpperCase().startsWith('B')) {
      tipoDoc = '03';
    }

    // Serie y correlativo desde S7 (serie, correlative, document_number, name)
    const rawDocStr = String(raw.document_number || raw.name || '').trim();
    const docMatch = rawDocStr.match(/(?:^|\s)([A-Z0-9]{4})[\/-](\d{1,8})$/i);
    const serie = String(raw.serie || docMatch?.[1] || '').trim().toUpperCase();
    const correlativo = String(
      raw.correlativo || raw.correlative || docMatch?.[2] || '',
    ).trim();

    if (!serie || !correlativo) {
      throw new BadRequestException(
        'Falta serie o correlativo (serie/correlative/document_number) en el payload de account_move.',
      );
    }

    const c51Match = String(raw.c51_name || raw.edi_c51_description || '').match(/\[(\d{4})\]/)?.[1];
    const tipoOperacion = String(raw.tipoOperacion || c51Match || '0101').trim();

    const ptName = String(raw.payment_term_name || '').toLowerCase();
    const isCredito = ptName.includes('credito') || ptName.includes('crédito') || ptName.includes('credit');
    const formaPago = raw.formaPago || {
      moneda: String(raw.currency_name || 'PEN').trim().toUpperCase(),
      tipo: isCredito ? ('Credito' as const) : ('Contado' as const),
      ...(isCredito ? { monto: Number(raw.amount_to_be_paid ?? raw.amount_withtaxed ?? 0) } : {}),
    };

    // Cliente desde S7 (client o partner_*)
    const partnerDoc = String(raw.partner_vat || raw.partner_document_number || '').trim() || '-';
    const partnerDigits = partnerDoc.replace(/\D/g, '');
    const partnerDocType = String(
      raw.identification_type_code ||
        (partnerDigits.length === 11 ? '6' : partnerDigits.length === 8 ? '1' : '0'),
    ).trim();

    const client = raw.client || {
      tipoDoc: partnerDocType,
      numDoc: partnerDoc,
      rznSocial: String(raw.partner_name || '').trim(),
      ...(raw.partner_address
        ? { address: { direccion: String(raw.partner_address).trim(), codigoPais: 'PE' } }
        : {}),
    };

    // Líneas desde S7 (details o move_lines)
    const rawLines = Array.isArray(raw.details)
      ? raw.details
      : Array.isArray(raw.move_lines)
        ? raw.move_lines.filter((l: any) => !l.type || l.type === 'L')
        : [];

    if (!rawLines.length) {
      throw new BadRequestException('El comprobante no tiene líneas (details o move_lines).');
    }

    const details = Array.isArray(raw.details)
      ? raw.details
      : rawLines.map((line: any) => {
          const qty = Math.max(0.0001, Number(line.quantity || 1));
          const valorVenta = round2(line.amount_untaxed_total ?? line.amount_untaxed ?? 0);
          const igv = round2(line.amount_tax_total ?? line.amount_tax ?? 0);
          const totalWithTax = round2(
            line.amount_withtaxed_total ?? line.amount_withtaxed ?? valorVenta + igv,
          );
          const firstTax = Array.isArray(line.move_lines_taxes) ? line.move_lines_taxes[0] : null;
          const pct = Number(firstTax?.percentage ?? (igv > 0 ? 18 : 0));
          const tipAfe = String(
            firstTax?.c7_code || (igv > 0 ? '10' : '30'),
          ).trim();

          return {
            codProducto: line.product_id ? String(line.product_id) : undefined,
            unidad: String(line.uom_code || 'NIU').trim().toUpperCase(),
            descripcion: String(line.label || line.name || 'ITEM').trim(),
            cantidad: qty,
            mtoValorUnitario: round4(valorVenta / qty),
            mtoValorVenta: valorVenta,
            mtoBaseIgv: valorVenta,
            porcentajeIgv: pct,
            igv,
            tipAfeIgv: tipAfe,
            mtoPrecioUnitario: round4(totalWithTax / qty),
          };
        });

    const reference =
      tipoDoc === '07' || tipoDoc === '08'
        ? raw.reference ||
          (raw.parent_name
            ? {
                tipDocAfectado: (String(raw.parent_name).trim().toUpperCase().startsWith('B')
                  ? '03'
                  : '01') as '01' | '03',
                numDocAfectado: String(raw.parent_name).trim(),
                codMotivo: String(raw.codMotivo || '01').trim(),
                desMotivo: String(
                  raw.edi_cancel_reason || raw.edi_refund_reason_description || 'ANULACION DE LA OPERACION',
                ).trim(),
              }
            : undefined)
        : undefined;

    return {
      ...(ruc ? { ruc } : {}),
      ...(envRaw ? { environment: envRaw as 'beta' | 'production' } : {}),
      ...(credentials ? { credentials } : {}),
      ...(company ? { company } : {}),
      client,
      document: {
        tipoDoc,
        tipoOperacion,
        serie,
        correlativo,
        fechaEmision: raw.date ? String(raw.date) : undefined,
        fecVencimiento: raw.date_due ? String(raw.date_due) : undefined,
        tipoMoneda: String(raw.currency_name || 'PEN').trim().toUpperCase(),
        formaPago,
        ...(reference ? { reference } : {}),
      },
      details,
      ...(Array.isArray(raw.legends) ? { legends: raw.legends } : {}),
      mtoImpVenta:
        raw.mtoImpVenta !== undefined
          ? Number(raw.mtoImpVenta)
          : raw.amount_withtaxed !== undefined
            ? Number(raw.amount_withtaxed)
            : undefined,
    };
  }

  private async resolveEmisor(
    clientId: number,
    dto: EmitCpeDto,
  ): Promise<{ emisor: SunatEmisorData; issuerId: number | null }> {
    const targetRuc = (dto.ruc || dto.company?.ruc || '').trim();
    if (!targetRuc) {
      throw new BadRequestException(
        'Debes enviar "ruc" (emisor registrado) o el objeto "company" completo.',
      );
    }

    // Si vienen company + credentials completos en el JSON, se usan directo (modo stateless)
    if (dto.company && dto.credentials) {
      decodeBase64Pfx(dto.credentials.certificateBase64);
      return {
        issuerId: null,
        emisor: {
          companyId: 0,
          ruc: dto.company.ruc.trim(),
          razonSocial: dto.company.razonSocial.trim(),
          nombreComercial: (dto.company.nombreComercial || dto.company.razonSocial).trim(),
          address: {
            ubigeo: (dto.company.address.ubigeo || dto.company.address.ubigueo)?.trim() || undefined,
            addressTypeCode: dto.company.address.codLocal?.trim() || '0000',
            cityName: dto.company.address.provincia?.trim() || undefined,
            countrySubentity: dto.company.address.departamento?.trim() || undefined,
            district: dto.company.address.distrito?.trim() || undefined,
            line: dto.company.address.direccion.trim(),
            countryCode: (dto.company.address.codigoPais || 'PE').trim().toUpperCase(),
          },
          solUser: dto.credentials.solUser.trim(),
          solPassword: dto.credentials.solPassword.trim(),
          certificateBase64: dto.credentials.certificateBase64.trim(),
          certificatePassword: dto.credentials.certificatePassword.trim(),
          testEnv: (dto.environment || 'beta') === 'beta',
        },
      };
    }

    // Buscar emisor registrado en s7_cpe.cpe_issuers
    const rows = await this.cpeDb.query<{
      issuer_id: number;
      ruc: string;
      razon_social: string;
      nombre_comercial: string | null;
      ubigeo: string | null;
      departamento: string | null;
      provincia: string | null;
      distrito: string | null;
      direccion: string;
      codigo_pais: string;
      cod_local: string;
      environment: 'beta' | 'production';
      sol_user: string;
      sol_password: string;
      certificate_base64: string;
      certificate_password: string;
      is_active: boolean;
    }>(
      `SELECT * FROM cpe_issuers WHERE client_id = $1 AND ruc = $2 LIMIT 1`,
      [clientId, targetRuc],
    );

    const issuer = rows[0];
    if (!issuer || !issuer.is_active) {
      throw new BadRequestException(
        `El RUC ${targetRuc} no está registrado o activo en este cliente API. Regístralo primero en POST /api/cpe/issuers o envía company + credentials en el JSON.`,
      );
    }

    const effectiveEnv = dto.environment || issuer.environment;
    return {
      issuerId: Number(issuer.issuer_id),
      emisor: {
        companyId: Number(issuer.issuer_id),
        ruc: issuer.ruc,
        razonSocial: issuer.razon_social,
        nombreComercial: issuer.nombre_comercial || issuer.razon_social,
        address: {
          ubigeo: issuer.ubigeo || undefined,
          addressTypeCode: issuer.cod_local || '0000',
          cityName: issuer.provincia || undefined,
          countrySubentity: issuer.departamento || undefined,
          district: issuer.distrito || undefined,
          line: issuer.direccion,
          countryCode: issuer.codigo_pais || 'PE',
        },
        solUser: dto.credentials?.solUser || issuer.sol_user,
        solPassword: dto.credentials?.solPassword || issuer.sol_password,
        certificateBase64: dto.credentials?.certificateBase64 || issuer.certificate_base64,
        certificatePassword:
          dto.credentials?.certificatePassword || issuer.certificate_password,
        testEnv: effectiveEnv === 'beta',
      },
    };
  }

  private buildDocumentData(emisor: SunatEmisorData, dto: EmitCpeDto): SunatDocumentData {
    const docTypeCode: SunatDocTypeCode = dto.document.tipoDoc;
    const serie = dto.document.serie.trim().toUpperCase();
    const corrNum = parseInt(String(dto.document.correlativo), 10);
    if (!Number.isFinite(corrNum) || corrNum <= 0) {
      throw new BadRequestException('document.correlativo debe ser un entero positivo.');
    }
    const correlativo = String(corrNum).padStart(8, '0');
    const documentId = `${serie}-${correlativo}`;

    if (docTypeCode === '01') {
      if (dto.client.tipoDoc !== '6' || !/^\d{11}$/.test(dto.client.numDoc.trim())) {
        throw new BadRequestException(
          'Para Factura (01), client.tipoDoc debe ser "6" y client.numDoc debe tener 11 dígitos.',
        );
      }
    }

    if ((docTypeCode === '07' || docTypeCode === '08') && !dto.document.reference) {
      throw new BadRequestException(
        `Para Nota ${docTypeCode} es obligatorio enviar document.reference (tipDocAfectado, numDocAfectado, codMotivo, desMotivo).`,
      );
    }

    const { issueDate, issueTime } = this.resolveDateAndTime(dto.document.fechaEmision);
    const dueDate = dto.document.fecVencimiento
      ? dto.document.fecVencimiento.slice(0, 10)
      : issueDate;
    const currencyCode = (dto.document.tipoMoneda || 'PEN').trim().toUpperCase();

    const subtotalMap = new Map<string, SunatTaxSubtotal>();
    let totalTaxAmount = 0;
    let lineExtensionAmount = 0;

    const items: SunatItemData[] = dto.details.map((d, idx) => {
      const qty = Math.max(0.0001, Number(d.cantidad));
      const valorVenta = round2(d.mtoValorVenta);
      const igv = round2(d.igv);
      const isc = round2(d.isc || 0);
      const lineTax = round2(igv + isc);
      const tipAfe = String(d.tipAfeIgv).trim();
      const schemeId = getTaxSchemeIdFromTipAfe(tipAfe);
      const scheme = TAX_SCHEME_MAP[schemeId] || TAX_SCHEME_MAP['1000'];

      const lineSubtotals: SunatTaxSubtotal[] = [];
      const igvSub: SunatTaxSubtotal = {
        taxableAmount: round2(d.mtoBaseIgv),
        taxAmount: igv,
        percent: Number(d.porcentajeIgv),
        taxCategoryId: getTaxCategoryFromTipAfe(tipAfe),
        taxExemptionReasonCode: tipAfe,
        taxSchemeId: scheme.id,
        taxSchemeName: scheme.name,
        taxTypeCode: scheme.taxTypeCode,
      };
      lineSubtotals.push(igvSub);
      this.accumulateTax(subtotalMap, igvSub);

      if (isc > 0) {
        const iscSub: SunatTaxSubtotal = {
          taxableAmount: round2(d.mtoBaseIsc ?? valorVenta),
          taxAmount: isc,
          percent: Number(d.porcentajeIsc ?? 10),
          taxCategoryId: 'S',
          taxExemptionReasonCode: '',
          taxSchemeId: '2000',
          taxSchemeName: 'ISC',
          taxTypeCode: 'EXC',
        };
        lineSubtotals.push(iscSub);
        this.accumulateTax(subtotalMap, iscSub);
      }

      totalTaxAmount = round2(totalTaxAmount + lineTax);
      lineExtensionAmount = round2(lineExtensionAmount + valorVenta);

      return {
        id: String(idx + 1),
        quantity: qty,
        unitCode: d.unidad.trim().toUpperCase(),
        lineExtensionAmount: valorVenta,
        unitPriceNoTax: round4(d.mtoValorUnitario),
        unitPriceWithTax: round4(d.mtoPrecioUnitario),
        priceTypeCode: ['10', '20', '30', '40'].includes(tipAfe) ? '01' : '02',
        taxAmount: lineTax,
        taxSubtotals: lineSubtotals,
        description: d.descripcion.trim(),
        sellersItemId: d.codProducto?.trim() || String(idx + 1),
        classificationCode: d.codProdSunat?.trim() || undefined,
      };
    });

    const taxInclusiveAmount = round2(lineExtensionAmount + totalTaxAmount);
    const payableAmount = round2(dto.mtoImpVenta ?? taxInclusiveAmount);

    const paymentTerms: SunatPaymentTerm[] = [];
    if (dto.document.formaPago?.tipo === 'Credito') {
      paymentTerms.push({
        paymentMeansId: 'Credito',
        amount: round2(dto.document.formaPago.monto ?? payableAmount),
      });
      (dto.document.formaPago.cuotas || []).forEach((c, idx) => {
        paymentTerms.push({
          paymentMeansId: `Cuota${String(idx + 1).padStart(3, '0')}`,
          amount: round2(c.monto),
          paymentDueDate: c.fechaPago.slice(0, 10),
        });
      });
    } else {
      paymentTerms.push({ paymentMeansId: 'Contado' });
    }

    const reference: SunatReferenceDoc | undefined = dto.document.reference
      ? {
          documentId: dto.document.reference.numDocAfectado.trim(),
          documentTypeCode: dto.document.reference.tipDocAfectado,
          reasonCode: dto.document.reference.codMotivo.trim(),
          reasonDescription: dto.document.reference.desMotivo.trim(),
        }
      : undefined;

    const legendAmountInWords = dto.legends?.find((l) => l.code === '1000')?.value;

    return {
      docTypeCode,
      operationTypeCode: dto.document.tipoOperacion?.trim() || '0101',
      serie,
      correlativo,
      documentId,
      issueDate,
      issueTime,
      dueDate,
      currencyCode,
      legendAmountInWords,
      emisor,
      cliente: {
        docNumber: dto.client.numDoc.trim(),
        docTypeCode: dto.client.tipoDoc.trim(),
        razonSocial: dto.client.rznSocial.trim(),
        address: dto.client.address?.direccion
          ? {
              line: dto.client.address.direccion.trim(),
              ubigeo: (dto.client.address.ubigeo || dto.client.address.ubigueo)?.trim() || undefined,
              cityName: dto.client.address.provincia?.trim() || undefined,
              countrySubentity: dto.client.address.departamento?.trim() || undefined,
              district: dto.client.address.distrito?.trim() || undefined,
              countryCode: (dto.client.address.codigoPais || 'PE').trim().toUpperCase(),
            }
          : undefined,
      },
      paymentTerms,
      totalTaxAmount,
      taxSubtotals: Array.from(subtotalMap.values()),
      lineExtensionAmount,
      taxInclusiveAmount,
      payableAmount,
      items,
      reference,
    };
  }

  private accumulateTax(map: Map<string, SunatTaxSubtotal>, sub: SunatTaxSubtotal): void {
    const key = `${sub.taxSchemeId}:${sub.taxExemptionReasonCode}`;
    const existing = map.get(key);
    if (existing) {
      existing.taxableAmount = round2(existing.taxableAmount + sub.taxableAmount);
      existing.taxAmount = round2(existing.taxAmount + sub.taxAmount);
    } else {
      map.set(key, { ...sub });
    }
  }

  private resolveDateAndTime(rawDate?: string): { issueDate: string; issueTime: string } {
    const str = String(rawDate || '').trim();
    const dateMatch = str.match(/^(\d{4}-\d{2}-\d{2})/);
    const timeMatch = str.match(/T(\d{2}:\d{2}:\d{2})/);
    if (dateMatch) {
      return {
        issueDate: dateMatch[1],
        issueTime: timeMatch?.[1] || '00:00:00',
      };
    }
    const lima = new Date(Date.now() - 5 * 60 * 60 * 1000);
    const iso = lima.toISOString();
    return { issueDate: iso.slice(0, 10), issueTime: iso.slice(11, 19) };
  }

  private async signXml(
    xmlContent: string,
    certBase64: string,
    certPassword: string,
  ): Promise<string> {
    const pfxBuffer = decodeBase64Pfx(certBase64);
    const tempPath = path.join(
      os.tmpdir(),
      `cpe-cert-${Date.now()}-${Math.random().toString(36).slice(2)}.pfx`,
    );
    fs.writeFileSync(tempPath, pfxBuffer);
    try {
      const rootMatch = xmlContent
        .replace(/^\uFEFF/, '')
        .trimStart()
        .match(/^<\?xml[\s\S]*?\?>\s*<(?:(?:\w+):)?([\w.-]+)/i);
      const rootName = rootMatch?.[1] || 'Invoice';

      const sig = new XmlSignature(tempPath, certPassword, xmlContent);
      (sig as unknown as { signXpath: string }).signXpath =
        `//*[local-name()='${rootName}']`;
      return await sig.getSignedXML();
    } finally {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // ignore
      }
    }
  }

  private buildZipBuffer(fileNameWithoutExt: string, xmlContent: string): Buffer {
    const zip = new AdmZip();
    zip.addFile(`${fileNameWithoutExt}.xml`, Buffer.from(xmlContent, 'utf8'));
    return zip.toBuffer();
  }

  private saveZipToStorage(ruc: string, fileName: string, buffer: Buffer): string {
    const basePath = process.env.STORAGE_PATH || path.join(process.cwd(), 'storage');
    const dir = path.join(basePath, 'cpe', ruc);
    fs.mkdirSync(dir, { recursive: true });
    const fullPath = path.join(dir, fileName);
    fs.writeFileSync(fullPath, buffer);
    return `/storage/cpe/${ruc}/${fileName}`;
  }
}
