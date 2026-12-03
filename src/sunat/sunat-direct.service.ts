import {
  BadRequestException,
  Injectable,
  Logger,
} from '@nestjs/common';
import AdmZip from 'adm-zip';
import { XmlSignature } from '@supernova-team/xml-sunat';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { JwtPayload } from '../auth/jwt-auth.guard';
import { TenantDatabaseService } from '../tenant-database/tenant-database.service';
import { SunatUblBuilderService } from './sunat-ubl-builder.service';
import { SunatSoapService } from './sunat-soap.service';
import {
  r2Prefixes,
  uploadFileFromDisk,
  uploadTwoZipsFromDisk,
} from './legacy/r2-storage.legacy';
import type {
  SunatClienteData,
  SunatDirectResponse,
  SunatDocTypeCode,
  SunatDocumentData,
  SunatEmisorData,
  SunatItemData,
  SunatPaymentTerm,
  SunatReferenceDoc,
  SunatTaxSubtotal,
} from './sunat-direct.types';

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

@Injectable()
export class SunatDirectService {
  private readonly logger = new Logger(SunatDirectService.name);

  constructor(
    private readonly tenantDb: TenantDatabaseService,
    private readonly ublBuilder: SunatUblBuilderService,
    private readonly soapService: SunatSoapService,
  ) {}

  async previewXml(
    rawBody: Record<string, any>,
    user: JwtPayload,
    forcedDocType?: SunatDocTypeCode,
  ): Promise<{
    success: boolean;
    environment: 'beta' | 'production';
    nombre: string;
    docTypeCode: SunatDocTypeCode;
    xml: string;
  }> {
    const docData = await this.prepareDocumentData(rawBody, user, forcedDocType);
    const xml = this.ublBuilder.buildXml(docData);
    const nombre = `${docData.emisor.ruc}-${docData.docTypeCode}-${docData.documentId}`;

    return {
      success: true,
      environment: docData.emisor.testEnv ? 'beta' : 'production',
      nombre,
      docTypeCode: docData.docTypeCode,
      xml,
    };
  }

  async sendDocument(
    rawBody: Record<string, any>,
    user: JwtPayload,
    forcedDocType?: SunatDocTypeCode,
  ): Promise<SunatDirectResponse> {
    const docData = await this.prepareDocumentData(rawBody, user, forcedDocType);
    const nombre = `${docData.emisor.ruc}-${docData.docTypeCode}-${docData.documentId}`;

    if (!docData.emisor.certificateBase64 || !docData.emisor.certificatePassword) {
      throw new BadRequestException(
        'No se encontró certificado digital (.pfx) o contraseña en edi_certificate para esta empresa.',
      );
    }

    const xmlUnsigned = this.ublBuilder.buildXml(docData);
    const xmlSigned = await this.signXmlWithBuffer(
      xmlUnsigned,
      docData.emisor.certificateBase64,
      docData.emisor.certificatePassword,
    );

    const zipBuffer = this.buildZipBuffer(nombre, xmlSigned);
    const zipBase64 = zipBuffer.toString('base64');
    const requestTempPath = this.saveTempFile(`request-${nombre}.zip`, zipBuffer);

    try {
      const cdrBase64 = await this.soapService.sendBill({
        zipBase64,
        fileNameWithoutExt: nombre,
        ruc: docData.emisor.ruc,
        solUser: docData.emisor.solUser,
        solPassword: docData.emisor.solPassword,
        testEnv: docData.emisor.testEnv,
      });

      const cdrZipBuffer = Buffer.from(cdrBase64, 'base64');
      const responseTempPath = this.saveTempFile(`response-${nombre}.zip`, cdrZipBuffer);

      let uploadResult: Record<string, unknown>;
      try {
        const storageUpload = await uploadTwoZipsFromDisk({
          requestPath: requestTempPath,
          requestName: `request-${nombre}.zip`,
          responsePath: responseTempPath,
          responseName: `response-${nombre}.zip`,
        });
        uploadResult = {
          success: true,
          ...storageUpload,
        };
      } catch (uploadError: any) {
        this.logger.warn(`Error guardando ZIPs en storage: ${uploadError?.message}`);
        uploadResult = {
          success: false,
          message: uploadError?.message || 'Error guardando archivos en storage',
        };
      } finally {
        this.safeUnlink(requestTempPath);
        this.safeUnlink(responseTempPath);
      }

      const cdr = this.soapService.parseCdrZip(cdrBase64);

      return {
        success: true,
        flow: 'sunat_direct',
        environment: docData.emisor.testEnv ? 'beta' : 'production',
        nombre,
        xml: xmlSigned,
        zip: zipBase64,
        cdrBase64,
        cdr,
        uploadResult,
        toDb: {
          xml_request: xmlSigned,
          xml_response: cdr.xmlContent || '',
          code_sunat: cdr.responseCode || '0',
          description_sunat: cdr.description || '',
          date: cdr.date,
        },
      };
    } catch (error) {
      try {
        await uploadFileFromDisk(
          requestTempPath,
          `request-${nombre}.zip`,
          r2Prefixes.request,
        );
      } catch {
        // Ignorar error de storage en fallo
      } finally {
        this.safeUnlink(requestTempPath);
      }
      throw error;
    }
  }

  private async prepareDocumentData(
    rawBody: Record<string, any>,
    user: JwtPayload,
    forcedDocType?: SunatDocTypeCode,
  ): Promise<SunatDocumentData> {
    const body = rawBody || {};
    const moveId = Number(body.move_id || body.moveId || 0);

    // 1. Si llega move_id, cargar el registro completo desde PostgreSQL vía fnc_account_move('s1')
    let dbMove: Record<string, any> | null = null;
    if (moveId > 0) {
      dbMove = await this.loadMoveFromDb(user, moveId, body.company_id);
    }

    // Combinar datos: el body puede traer datos editados o payload estructurado, DB completa lo que falte
    const mergedSource = { ...(dbMove || {}), ...body };
    const companyId = await this.resolveCompanyId(user, mergedSource.company_id);

    // 2. Resolver Emisor + Credenciales SOL + Certificado + Entorno (Beta/Prod) desde BD
    const emisor = await this.loadEmisorAndCredentialsFromDb(user, companyId, body);

    // 3. Resolver Tipo de Documento (01, 03, 07, 08)
    const docTypeCode = this.resolveDocTypeCode(mergedSource, forcedDocType);

    // 4. Resolver Serie y Correlativo
    const { serie, correlativo, documentId } = this.resolveSerieAndCorrelativo(
      mergedSource,
      docTypeCode,
    );

    // 5. Resolver Fechas y Moneda
    const { issueDate, issueTime } = this.resolveDateAndTime(
      mergedSource.fechaEmision || mergedSource.date,
    );
    const dueDate = this.resolveDueDate(
      mergedSource.fecVencimiento || mergedSource.date_due,
      issueDate,
    );
    const currencyCode = String(
      mergedSource.tipoMoneda || mergedSource.currency_name || 'PEN',
    )
      .trim()
      .toUpperCase();

    // 6. Resolver Tipo de Operación (Catálogo 51)
    const operationTypeCode = await this.resolveOperationTypeCode(
      user.database,
      mergedSource,
    );

    // 7. Resolver Cliente desde BD (partner) o payload
    const cliente = await this.resolveCliente(user.database, mergedSource, docTypeCode);

    // 8. Resolver Líneas y Totales Tributarios
    const {
      items,
      taxSubtotals,
      totalTaxAmount,
      lineExtensionAmount,
      taxInclusiveAmount,
      payableAmount,
    } = await this.resolveItemsAndTotals(user.database, mergedSource);

    // 9. Forma de pago (Contado / Credito)
    const paymentTerms = this.resolvePaymentTerms(mergedSource, payableAmount);

    // 10. Referencia si es Nota de Crédito (07) o Nota de Débito (08)
    let reference: SunatReferenceDoc | undefined;
    if (docTypeCode === '07' || docTypeCode === '08') {
      reference = await this.resolveReferenceDoc(user.database, mergedSource, docTypeCode);
    }

    const legendAmountInWords =
      mergedSource.legends?.find?.((l: any) => String(l.code) === '1000')?.value ||
      mergedSource.edi_legend_value ||
      undefined;

    return {
      docTypeCode,
      operationTypeCode,
      serie,
      correlativo,
      documentId,
      issueDate,
      issueTime,
      dueDate,
      currencyCode,
      legendAmountInWords,
      emisor,
      cliente,
      paymentTerms,
      totalTaxAmount,
      taxSubtotals,
      lineExtensionAmount,
      taxInclusiveAmount,
      payableAmount,
      items,
      reference,
    };
  }

  private async loadMoveFromDb(
    user: JwtPayload,
    moveId: number,
    explicitCompanyId?: number,
  ): Promise<Record<string, any>> {
    const companiesParam = explicitCompanyId ? [Number(explicitCompanyId)] : [1];
    const rows = await this.tenantDb.query<{ oj_data: any }>(
      user.database,
      `SELECT oj_data FROM fnc_account_move($1, $2, $3::jsonb, 's1', $4::jsonb)`,
      [
        user.userId,
        user.groupId,
        JSON.stringify(companiesParam),
        JSON.stringify([moveId]),
      ],
    );

    const record = Array.isArray(rows[0]?.oj_data)
      ? rows[0].oj_data[0]
      : rows[0]?.oj_data;

    if (!record) {
      throw new BadRequestException(
        `No se encontró el comprobante account_move con move_id=${moveId}.`,
      );
    }
    return record;
  }

  private async resolveCompanyId(
    user: JwtPayload,
    explicitCompanyId?: unknown,
  ): Promise<number> {
    const parsed = Number(explicitCompanyId);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }

    const rows = await this.tenantDb.query<{ company_id: number }>(
      user.database,
      `SELECT company_id FROM company WHERE group_id = $1 AND state = 'A' ORDER BY position ASC NULLS LAST, company_id ASC LIMIT 1`,
      [user.groupId],
    );

    if (!rows[0]?.company_id) {
      throw new BadRequestException(
        `No se encontró una empresa activa para group_id=${user.groupId}.`,
      );
    }
    return Number(rows[0].company_id);
  }

  private async loadEmisorAndCredentialsFromDb(
    user: JwtPayload,
    companyId: number,
    body: Record<string, any>,
  ): Promise<SunatEmisorData> {
    const compRows = await this.tenantDb.query<{
      company_id: number;
      ruc: string | null;
      razon_social: string | null;
      street: string | null;
      zip: string | null;
      country_code: string | null;
      departamento: string | null;
      provincia: string | null;
      distrito: string | null;
      ubigeo: string | null;
    }>(
      user.database,
      `SELECT
         c.company_id,
         p.identification_number AS ruc,
         p.name AS razon_social,
         p.street,
         p.zip,
         l1.code AS country_code,
         l2.name AS departamento,
         l3.name AS provincia,
         l4.name AS distrito,
         l4.code AS ubigeo
       FROM company c
       JOIN partner p ON p.partner_id = c.partner_id
       LEFT JOIN location_n1 l1 ON l1.ln1_id = p.ln1_id
       LEFT JOIN location_n2 l2 ON l2.ln2_id = p.ln2_id
       LEFT JOIN location_n3 l3 ON l3.ln3_id = p.ln3_id
       LEFT JOIN location_n4 l4 ON l4.ln4_id = p.ln4_id
       WHERE c.company_id = $1
       LIMIT 1`,
      [companyId],
    );

    const comp = compRows[0];
    if (!comp) {
      throw new BadRequestException(`No existe la empresa con company_id=${companyId}.`);
    }

    const ruc = String(comp.ruc || body.company?.ruc || '').trim();
    const razonSocial = String(comp.razon_social || body.company?.razonSocial || '').trim();
    const street = String(comp.street || body.company?.address?.direccion || '').trim();

    if (!/^\d{11}$/.test(ruc)) {
      throw new BadRequestException(
        `La empresa (company_id=${companyId}) no tiene un RUC válido de 11 dígitos en partner.identification_number.`,
      );
    }
    if (!razonSocial) {
      throw new BadRequestException(
        `La empresa (company_id=${companyId}) no tiene razón social en partner.name.`,
      );
    }
    if (!street) {
      throw new BadRequestException(
        `La empresa (company_id=${companyId}) no tiene dirección fiscal en partner.street.`,
      );
    }

    const paramRows = await this.tenantDb.query<{
      parameter_code: string;
      company_id: number | null;
      value: string | null;
    }>(
      user.database,
      `SELECT p.parameter_code, p.company_id, pv.value
       FROM parameter p
       LEFT JOIN parameter_values pv ON pv.parameter_id = p.parameter_id
       WHERE p.group_id = $1
         AND p.parameter_code IN ('edi_test_env', 'edi_provider_username', 'edi_provider_password', 'edi_certificate_id')
         AND (p.company_id = $2 OR p.company_id IS NULL)
       ORDER BY p.company_id DESC NULLS LAST`,
      [user.groupId, companyId],
    );

    const paramMap = new Map<string, string>();
    for (const row of paramRows) {
      if (!paramMap.has(row.parameter_code) && row.value !== null && row.value !== undefined) {
        paramMap.set(row.parameter_code, String(row.value).trim());
      }
    }

    const rawTestEnv =
      body.testEnv !== undefined ? String(body.testEnv) : paramMap.get('edi_test_env') ?? '1';
    const testEnv = rawTestEnv === '1' || rawTestEnv.toLowerCase() === 'true';

    const solUser = String(
      paramMap.get('edi_provider_username') || body.emisor?.usuario_emisor || '',
    ).trim();
    const solPassword = String(
      paramMap.get('edi_provider_password') || body.emisor?.clave_emisor || '',
    ).trim();

    if (!solUser || !solPassword) {
      throw new BadRequestException(
        `Faltan credenciales SOL (edi_provider_username / edi_provider_password) en parameter para group_id=${user.groupId}, company_id=${companyId}.`,
      );
    }

    const certIdParam = Number(paramMap.get('edi_certificate_id') || 0);
    const certRows = await this.tenantDb.query<{
      certificate_id: number;
      certificate: string | null;
      password: string | null;
    }>(
      user.database,
      certIdParam > 0
        ? `SELECT certificate_id, certificate, password FROM edi_certificate WHERE certificate_id = $1 AND state = 'A' LIMIT 1`
        : `SELECT certificate_id, certificate, password FROM edi_certificate WHERE company_id = $1 AND state = 'A' ORDER BY certificate_id DESC LIMIT 1`,
      [certIdParam > 0 ? certIdParam : companyId],
    );

    const cert = certRows[0];
    const certificateBase64 = String(
      cert?.certificate || body.emisor?.certificadoBase64 || '',
    ).trim();
    const certificatePassword = String(
      cert?.password || body.emisor?.certPassword || '',
    ).trim();

    if (!certificateBase64 || !certificatePassword) {
      throw new BadRequestException(
        `Falta el certificado digital (.pfx en Base64) o su contraseña en edi_certificate para company_id=${companyId}.`,
      );
    }

    return {
      companyId,
      ruc,
      razonSocial,
      nombreComercial: String(body.company?.nombreComercial || razonSocial).trim(),
      address: {
        ubigeo: String(comp.ubigeo || comp.zip || body.company?.address?.ubigueo || '').trim() || undefined,
        addressTypeCode: '0000',
        cityName: String(comp.provincia || body.company?.address?.provincia || '').trim() || undefined,
        countrySubentity: String(comp.departamento || body.company?.address?.departamento || '').trim() || undefined,
        district: String(comp.distrito || body.company?.address?.distrito || '').trim() || undefined,
        line: street,
        countryCode: String(comp.country_code || 'PE').trim().toUpperCase(),
      },
      solUser,
      solPassword,
      certificateBase64,
      certificatePassword,
      testEnv,
    };
  }

  private resolveDocTypeCode(
    source: Record<string, any>,
    forced?: SunatDocTypeCode,
  ): SunatDocTypeCode {
    if (forced) return forced;

    const rawCode = String(
      source.tipoDoc || source.document_type_code || '',
    ).trim();
    if (rawCode === '01' || rawCode === '03' || rawCode === '07' || rawCode === '08') {
      return rawCode;
    }

    const fromName = String(source.document_type_name || '').match(/\((\d{2})\)/)?.[1];
    if (fromName === '01' || fromName === '03' || fromName === '07' || fromName === '08') {
      return fromName;
    }

    const serie = String(source.serie || '').trim().toUpperCase();
    if (source.move_type === 'out_refund' || source.codMotivo) return '07';
    if (serie.startsWith('B')) return '03';
    if (serie.startsWith('F')) return '01';

    throw new BadRequestException(
      'No se pudo determinar el tipo de documento SUNAT (01, 03, 07, 08). Envía tipoDoc o document_type_code.',
    );
  }

  private resolveSerieAndCorrelativo(
    source: Record<string, any>,
    docTypeCode: SunatDocTypeCode,
  ): { serie: string; correlativo: string; documentId: string } {
    const rawDoc = String(source.document_number || source.name || '').trim();
    const parsedMatch = rawDoc.match(/(?:^|\s)([A-Z0-9]{4})[\/-](\d{1,8})$/i);

    const serie = String(source.serie || parsedMatch?.[1] || '')
      .trim()
      .toUpperCase();
    const rawCorr = String(
      source.correlativo || source.correlative || parsedMatch?.[2] || '',
    ).trim();

    if (!/^[A-Z0-9]{4}$/.test(serie)) {
      throw new BadRequestException(
        `Serie inválida o faltante ("${serie}") para comprobante tipo ${docTypeCode}.`,
      );
    }

    const corrNum = parseInt(rawCorr, 10);
    if (!Number.isFinite(corrNum) || corrNum <= 0) {
      throw new BadRequestException(
        `Correlativo inválido o faltante ("${rawCorr}") para serie ${serie}.`,
      );
    }

    const correlativo = String(corrNum).padStart(8, '0');
    return {
      serie,
      correlativo,
      documentId: `${serie}-${correlativo}`,
    };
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

    const now = new Date();
    const lima = new Date(now.getTime() - 5 * 60 * 60 * 1000);
    const iso = lima.toISOString();
    return {
      issueDate: iso.slice(0, 10),
      issueTime: iso.slice(11, 19),
    };
  }

  private resolveDueDate(rawDueDate: string | undefined, fallbackDate: string): string {
    const str = String(rawDueDate || '').trim();
    const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : fallbackDate;
  }

  private async resolveOperationTypeCode(
    database: string,
    source: Record<string, any>,
  ): Promise<string> {
    if (/^\d{4}$/.test(String(source.tipoOperacion || '').trim())) {
      return String(source.tipoOperacion).trim();
    }
    const fromC51Name = String(source.c51_name || '').match(/\[(\d{4})\]/)?.[1];
    if (fromC51Name) return fromC51Name;

    const ediC51Id = Number(source.edi_c51_id || 0);
    if (ediC51Id > 0) {
      const rows = await this.tenantDb.query<{ code: string }>(
        database,
        `SELECT code FROM edi_c51 WHERE edi_c51_id = $1 LIMIT 1`,
        [ediC51Id],
      );
      if (rows[0]?.code) return String(rows[0].code).trim();
    }

    return '0101';
  }

  private async resolveCliente(
    database: string,
    source: Record<string, any>,
    docTypeCode: SunatDocTypeCode,
  ): Promise<SunatClienteData> {
    if (source.client && typeof source.client === 'object') {
      const docNumber = String(source.client.numDoc || '').trim();
      const docType = String(source.client.tipoDoc || '').trim();
      const razonSocial = String(source.client.rznSocial || '').trim();
      this.validateClienteDoc(docTypeCode, docType, docNumber, razonSocial);

      return {
        docNumber,
        docTypeCode: docType,
        razonSocial,
        address: source.client.address?.direccion
          ? {
              line: String(source.client.address.direccion).trim(),
              ubigeo: source.client.address.ubigeo || undefined,
              cityName: source.client.address.provincia || undefined,
              countrySubentity: source.client.address.departamento || undefined,
              district: source.client.address.distrito || undefined,
              countryCode: source.client.address.codigoPais || 'PE',
            }
          : undefined,
      };
    }

    const partnerId = Number(source.commercial_partner_id || source.partner_id || 0);
    if (!partnerId) {
      throw new BadRequestException('Falta el cliente (client o partner_id) del comprobante.');
    }

    const rows = await this.tenantDb.query<{
      name: string | null;
      identification_number: string | null;
      id_type_code: string | null;
      street: string | null;
      zip: string | null;
      country_code: string | null;
      departamento: string | null;
      provincia: string | null;
      distrito: string | null;
      ubigeo: string | null;
    }>(
      database,
      `SELECT
         p.name,
         p.identification_number,
         pit.code AS id_type_code,
         p.street,
         p.zip,
         l1.code AS country_code,
         l2.name AS departamento,
         l3.name AS provincia,
         l4.name AS distrito,
         l4.code AS ubigeo
       FROM partner p
       LEFT JOIN partner_identification_type pit ON pit.identification_type_id = p.identification_type_id
       LEFT JOIN location_n1 l1 ON l1.ln1_id = p.ln1_id
       LEFT JOIN location_n2 l2 ON l2.ln2_id = p.ln2_id
       LEFT JOIN location_n3 l3 ON l3.ln3_id = p.ln3_id
       LEFT JOIN location_n4 l4 ON l4.ln4_id = p.ln4_id
       WHERE p.partner_id = $1
       LIMIT 1`,
      [partnerId],
    );

    const partner = rows[0];
    if (!partner) {
      throw new BadRequestException(`No se encontró el cliente partner_id=${partnerId}.`);
    }

    const docNumber = String(partner.identification_number || source.partner_vat || '').trim() || '-';
    let clientDocType = String(partner.id_type_code || '').trim();
    if (!clientDocType) {
      const cleanDigits = docNumber.replace(/\D/g, '');
      if (cleanDigits.length === 11) clientDocType = '6';
      else if (cleanDigits.length === 8) clientDocType = '1';
      else clientDocType = '0';
    }

    const razonSocial = String(partner.name || source.partner_name || '').trim();
    this.validateClienteDoc(docTypeCode, clientDocType, docNumber, razonSocial);

    return {
      docNumber,
      docTypeCode: clientDocType,
      razonSocial,
      address: partner.street
        ? {
            line: String(partner.street).trim(),
            ubigeo: partner.ubigeo || partner.zip || undefined,
            cityName: partner.provincia || undefined,
            countrySubentity: partner.departamento || undefined,
            district: partner.distrito || undefined,
            countryCode: partner.country_code || 'PE',
          }
        : undefined,
    };
  }

  private validateClienteDoc(
    docTypeCode: SunatDocTypeCode,
    clientDocType: string,
    docNumber: string,
    razonSocial: string,
  ): void {
    if (!razonSocial) {
      throw new BadRequestException('El cliente no tiene razón social / nombre.');
    }
    if (docTypeCode === '01') {
      if (clientDocType !== '6' || !/^\d{11}$/.test(docNumber)) {
        throw new BadRequestException(
          `Para Factura (01) el cliente debe tener RUC (tipo 6) de 11 dígitos. Recibido: tipo="${clientDocType}", doc="${docNumber}".`,
        );
      }
    }
  }

  private async resolveItemsAndTotals(
    database: string,
    source: Record<string, any>,
  ): Promise<{
    items: SunatItemData[];
    taxSubtotals: SunatTaxSubtotal[];
    totalTaxAmount: number;
    lineExtensionAmount: number;
    taxInclusiveAmount: number;
    payableAmount: number;
  }> {
    // Caso 1: Viene en formato estructurado tipo apisperuPayload (`details`)
    if (Array.isArray(source.details) && source.details.length > 0) {
      return this.mapStructuredDetails(source.details, source);
    }

    // Caso 2: Viene en formato ERP (`move_lines`)
    const rawLines = Array.isArray(source.move_lines)
      ? source.move_lines.filter((l: any) => !l.type || l.type === 'L')
      : [];

    if (rawLines.length === 0) {
      throw new BadRequestException('El comprobante no contiene líneas de detalle.');
    }

    // Cargar códigos UOM desde DB para no adivinar
    const uomIds = Array.from(
      new Set(rawLines.map((l: any) => Number(l.uom_id)).filter((id: number) => id > 0)),
    );
    const uomMap = new Map<number, string>();
    if (uomIds.length > 0) {
      const uomRows = await this.tenantDb.query<{ uom_id: number; uom_code: string | null }>(
        database,
        `SELECT uom_id, uom_code FROM uom WHERE uom_id = ANY($1::bigint[])`,
        [uomIds],
      );
      for (const r of uomRows) {
        if (r.uom_code) uomMap.set(Number(r.uom_id), String(r.uom_code).trim().toUpperCase());
      }
    }

    const subtotalAccumulator = new Map<string, SunatTaxSubtotal>();
    let totalTaxAmount = 0;
    let lineExtensionAmount = 0;

    const items: SunatItemData[] = rawLines.map((line: any, index: number) => {
      const qty = Math.max(0.0001, Number(line.quantity || 1));
      const untaxed = round2(line.amount_untaxed_total ?? line.amount_untaxed ?? 0);
      const lineTaxTotal = round2(line.amount_tax_total ?? line.amount_tax ?? 0);
      const totalWithTax = round2(
        line.amount_withtaxed_total ?? line.amount_withtaxed ?? untaxed + lineTaxTotal,
      );
      const unitCode =
        String(line.uom_code || uomMap.get(Number(line.uom_id)) || 'NIU')
          .trim()
          .toUpperCase();

      const lineTaxes = Array.isArray(line.move_lines_taxes) ? line.move_lines_taxes : [];
      const lineSubtotals: SunatTaxSubtotal[] = [];

      if (lineTaxes.length > 0) {
        for (const t of lineTaxes) {
          const taxAmount = round2(t.amount ?? t.tax ?? 0);
          const percent = Number(t.percentage ?? 0);
          const tipAfe = String(
            t.c7_code || (taxAmount > 0 ? '10' : percent === 0 ? '30' : '10'),
          ).trim();
          const schemeId = String(
            t.c5_code || getTaxSchemeIdFromTipAfe(tipAfe),
          ).trim();
          const scheme = TAX_SCHEME_MAP[schemeId] || TAX_SCHEME_MAP['1000'];

          const sub: SunatTaxSubtotal = {
            taxableAmount: round2(t.base_amount ?? untaxed),
            taxAmount,
            percent,
            taxCategoryId: getTaxCategoryFromTipAfe(tipAfe),
            taxExemptionReasonCode: tipAfe,
            taxSchemeId: scheme.id,
            taxSchemeName: scheme.name,
            taxTypeCode: scheme.taxTypeCode,
          };
          lineSubtotals.push(sub);
          this.accumulateTaxSubtotal(subtotalAccumulator, sub);
        }
      } else {
        const tipAfe = lineTaxTotal > 0 ? '10' : '30';
        const schemeId = getTaxSchemeIdFromTipAfe(tipAfe);
        const scheme = TAX_SCHEME_MAP[schemeId];
        const sub: SunatTaxSubtotal = {
          taxableAmount: untaxed,
          taxAmount: lineTaxTotal,
          percent: lineTaxTotal > 0 ? 18 : 0,
          taxCategoryId: getTaxCategoryFromTipAfe(tipAfe),
          taxExemptionReasonCode: tipAfe,
          taxSchemeId: scheme.id,
          taxSchemeName: scheme.name,
          taxTypeCode: scheme.taxTypeCode,
        };
        lineSubtotals.push(sub);
        this.accumulateTaxSubtotal(subtotalAccumulator, sub);
      }

      totalTaxAmount = round2(totalTaxAmount + lineTaxTotal);
      lineExtensionAmount = round2(lineExtensionAmount + untaxed);

      return {
        id: String(index + 1),
        quantity: qty,
        unitCode,
        lineExtensionAmount: untaxed,
        unitPriceNoTax: round4(untaxed / qty),
        unitPriceWithTax: round4(totalWithTax / qty),
        priceTypeCode: '01',
        taxAmount: lineTaxTotal,
        taxSubtotals: lineSubtotals,
        description: String(line.label || line.name || 'ITEM').trim(),
        sellersItemId: line.product_id ? String(line.product_id) : String(index + 1),
      };
    });

    const taxInclusiveAmount = round2(lineExtensionAmount + totalTaxAmount);

    return {
      items,
      taxSubtotals: Array.from(subtotalAccumulator.values()),
      totalTaxAmount,
      lineExtensionAmount,
      taxInclusiveAmount,
      payableAmount: round2(source.amount_withtaxed ?? taxInclusiveAmount),
    };
  }

  private mapStructuredDetails(
    details: any[],
    source: Record<string, any>,
  ): {
    items: SunatItemData[];
    taxSubtotals: SunatTaxSubtotal[];
    totalTaxAmount: number;
    lineExtensionAmount: number;
    taxInclusiveAmount: number;
    payableAmount: number;
  } {
    const subtotalAccumulator = new Map<string, SunatTaxSubtotal>();
    let totalTaxAmount = 0;
    let lineExtensionAmount = 0;

    const items: SunatItemData[] = details.map((d: any, idx: number) => {
      const qty = Math.max(0.0001, Number(d.cantidad || 1));
      const valorVenta = round2(d.mtoValorVenta ?? 0);
      const igv = round2(d.igv ?? 0);
      const isc = round2(d.isc ?? 0);
      const lineTax = round2(igv + isc);
      const tipAfe = String(d.tipAfeIgv || '10').trim();
      const schemeId = getTaxSchemeIdFromTipAfe(tipAfe);
      const scheme = TAX_SCHEME_MAP[schemeId] || TAX_SCHEME_MAP['1000'];

      const lineSubtotals: SunatTaxSubtotal[] = [];
      const igvSub: SunatTaxSubtotal = {
        taxableAmount: round2(d.mtoBaseIgv ?? valorVenta),
        taxAmount: igv,
        percent: Number(d.porcentajeIgv ?? 18),
        taxCategoryId: getTaxCategoryFromTipAfe(tipAfe),
        taxExemptionReasonCode: tipAfe,
        taxSchemeId: scheme.id,
        taxSchemeName: scheme.name,
        taxTypeCode: scheme.taxTypeCode,
      };
      lineSubtotals.push(igvSub);
      this.accumulateTaxSubtotal(subtotalAccumulator, igvSub);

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
        this.accumulateTaxSubtotal(subtotalAccumulator, iscSub);
      }

      totalTaxAmount = round2(totalTaxAmount + lineTax);
      lineExtensionAmount = round2(lineExtensionAmount + valorVenta);

      return {
        id: String(idx + 1),
        quantity: qty,
        unitCode: String(d.unidad || 'NIU').trim().toUpperCase(),
        lineExtensionAmount: valorVenta,
        unitPriceNoTax: round4(d.mtoValorUnitario ?? valorVenta / qty),
        unitPriceWithTax: round4(d.mtoPrecioUnitario ?? (valorVenta + lineTax) / qty),
        priceTypeCode: tipAfe === '10' || tipAfe === '20' || tipAfe === '30' || tipAfe === '40' ? '01' : '02',
        taxAmount: lineTax,
        taxSubtotals: lineSubtotals,
        description: String(d.descripcion || 'ITEM').trim(),
        sellersItemId: d.codProducto ? String(d.codProducto) : String(idx + 1),
        classificationCode: d.codProdSunat ? String(d.codProdSunat) : undefined,
      };
    });

    const taxInclusiveAmount = round2(lineExtensionAmount + totalTaxAmount);

    return {
      items,
      taxSubtotals: Array.from(subtotalAccumulator.values()),
      totalTaxAmount,
      lineExtensionAmount,
      taxInclusiveAmount,
      payableAmount: round2(source.mtoImpVenta ?? source.amount_withtaxed ?? taxInclusiveAmount),
    };
  }

  private accumulateTaxSubtotal(
    map: Map<string, SunatTaxSubtotal>,
    sub: SunatTaxSubtotal,
  ): void {
    const key = `${sub.taxSchemeId}:${sub.taxExemptionReasonCode}`;
    const existing = map.get(key);
    if (existing) {
      existing.taxableAmount = round2(existing.taxableAmount + sub.taxableAmount);
      existing.taxAmount = round2(existing.taxAmount + sub.taxAmount);
    } else {
      map.set(key, { ...sub });
    }
  }

  private resolvePaymentTerms(
    source: Record<string, any>,
    payableAmount: number,
  ): SunatPaymentTerm[] {
    if (source.formaPago && typeof source.formaPago === 'object') {
      const tipo = String(source.formaPago.tipo || 'Contado');
      if (tipo.toLowerCase() === 'credito') {
        const terms: SunatPaymentTerm[] = [
          {
            paymentMeansId: 'Credito',
            amount: round2(source.formaPago.monto ?? payableAmount),
          },
        ];
        if (Array.isArray(source.formaPago.cuotas)) {
          source.formaPago.cuotas.forEach((c: any, idx: number) => {
            terms.push({
              paymentMeansId: `Cuota${String(idx + 1).padStart(3, '0')}`,
              amount: round2(c.monto ?? c.amount ?? 0),
              paymentDueDate: String(c.fechaPago || c.paymentDueDate || '').slice(0, 10),
            });
          });
        }
        return terms;
      }
      return [{ paymentMeansId: 'Contado' }];
    }

    const ptName = String(source.payment_term_name || '').toLowerCase();
    const isCredito =
      ptName.includes('credito') ||
      ptName.includes('crédito') ||
      ptName.includes('credit');

    if (isCredito) {
      const amount = round2(source.amount_to_be_paid ?? payableAmount);
      const dueDate = String(source.date_due || source.date || '').slice(0, 10);
      return [
        { paymentMeansId: 'Credito', amount },
        ...(dueDate
          ? [{ paymentMeansId: 'Cuota001', amount, paymentDueDate: dueDate }]
          : []),
      ];
    }

    return [{ paymentMeansId: 'Contado' }];
  }

  private async resolveReferenceDoc(
    database: string,
    source: Record<string, any>,
    docTypeCode: SunatDocTypeCode,
  ): Promise<SunatReferenceDoc> {
    let documentId = String(source.numDocAfectado || '').trim();
    let refTypeCode = String(source.tipDocAfectado || '').trim();

    if ((!documentId || !refTypeCode) && Number(source.parent_id) > 0) {
      const parentRows = await this.tenantDb.query<{
        serie: string | null;
        correlative: string | null;
        document_number: string | null;
        doc_code: string | null;
      }>(
        database,
        `SELECT am.serie, am.correlative, am.document_number, dt.code AS doc_code
         FROM account_move am
         LEFT JOIN document_type dt ON dt.document_type_id = am.document_type_id
         WHERE am.move_id = $1
         LIMIT 1`,
        [Number(source.parent_id)],
      );
      const p = parentRows[0];
      if (p) {
        if (!documentId) {
          documentId =
            p.serie && p.correlative
              ? `${p.serie}-${String(p.correlative).padStart(8, '0')}`
              : String(p.document_number || '').trim();
        }
        if (!refTypeCode) {
          refTypeCode = String(p.doc_code || (documentId.startsWith('B') ? '03' : '01')).trim();
        }
      }
    }

    let reasonCode = String(source.codMotivo || '').trim();
    let reasonDescription = String(
      source.desMotivo || source.edi_refund_reason_description || '',
    ).trim();

    if ((!reasonCode || !reasonDescription) && Number(source.edi_refund_reason_id) > 0) {
      const rrRows = await this.tenantDb.query<{ code: string; description: string }>(
        database,
        `SELECT code, description FROM edi_refund_reason WHERE edi_refund_reason_id = $1 LIMIT 1`,
        [Number(source.edi_refund_reason_id)],
      );
      if (rrRows[0]) {
        if (!reasonCode) reasonCode = String(rrRows[0].code).trim();
        if (!reasonDescription) reasonDescription = String(rrRows[0].description).trim();
      }
    }

    if (!documentId || !refTypeCode) {
      throw new BadRequestException(
        `Falta el documento de referencia (numDocAfectado/tipDocAfectado o parent_id) para la Nota ${docTypeCode}.`,
      );
    }
    if (!reasonCode || !reasonDescription) {
      throw new BadRequestException(
        `Falta el motivo (codMotivo/desMotivo o edi_refund_reason_id) para la Nota ${docTypeCode}.`,
      );
    }

    return {
      documentId,
      documentTypeCode: refTypeCode,
      reasonCode,
      reasonDescription,
    };
  }

  private async signXmlWithBuffer(
    xmlContent: string,
    certBase64: string,
    certPassword: string,
  ): Promise<string> {
    const pfxBuffer = decodeBase64Pfx(certBase64);
    const tempPath = path.join(
      os.tmpdir(),
      `sunat-cert-${Date.now()}-${Math.random().toString(36).slice(2)}.pfx`,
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
      this.safeUnlink(tempPath);
    }
  }

  private buildZipBuffer(fileNameWithoutExt: string, xmlContent: string): Buffer {
    const zip = new AdmZip();
    zip.addFile(`${fileNameWithoutExt}.xml`, Buffer.from(xmlContent, 'utf8'));
    return zip.toBuffer();
  }

  private saveTempFile(fileName: string, buffer: Buffer): string {
    const dir = path.join(os.tmpdir(), 's7-sunat-zips');
    fs.mkdirSync(dir, { recursive: true });
    const fullPath = path.join(dir, `${Date.now()}-${fileName}`);
    fs.writeFileSync(fullPath, buffer);
    return fullPath;
  }

  private safeUnlink(filePath: string): void {
    try {
      if (filePath && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // Ignorar errores al limpiar archivos temporales
    }
  }
}
