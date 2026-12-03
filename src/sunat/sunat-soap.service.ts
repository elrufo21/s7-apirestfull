import { Injectable, HttpException, HttpStatus } from '@nestjs/common';
import axios from 'axios';
import AdmZip from 'adm-zip';
import { XMLParser } from 'fast-xml-parser';
import type { SunatCdrResult } from './sunat-direct.types';

const SUNAT_ENDPOINTS = {
  beta: 'https://e-beta.sunat.gob.pe/ol-ti-itcpfegem-beta/billService',
  production: 'https://e-factura.sunat.gob.pe/ol-ti-itcpfegem/billService',
} as const;

export class SunatSoapException extends HttpException {
  sunatCode?: string;
  details?: Record<string, unknown>;
  sentSoap?: string;

  constructor(
    message: string,
    status: number,
    extra?: {
      sunatCode?: string;
      details?: Record<string, unknown>;
      sentSoap?: string;
    },
  ) {
    super(message, status);
    this.sunatCode = extra?.sunatCode;
    this.details = extra?.details;
    this.sentSoap = extra?.sentSoap;
  }
}

@Injectable()
export class SunatSoapService {
  private readonly soapParser = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
  });

  private readonly cdrParser = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
  });

  resolveEndpoint(testEnv: boolean): string {
    return testEnv ? SUNAT_ENDPOINTS.beta : SUNAT_ENDPOINTS.production;
  }

  resolveSolUsername(ruc: string, solUser: string): string {
    const cleanRuc = String(ruc || '').trim();
    const cleanUser = String(solUser || '').trim();
    if (cleanRuc && cleanUser && !cleanUser.startsWith(cleanRuc)) {
      return `${cleanRuc}${cleanUser}`;
    }
    return cleanUser;
  }

  async sendBill(params: {
    zipBase64: string;
    fileNameWithoutExt: string;
    ruc: string;
    solUser: string;
    solPassword: string;
    testEnv: boolean;
  }): Promise<string> {
    const { zipBase64, fileNameWithoutExt, ruc, solUser, solPassword, testEnv } = params;

    if (!zipBase64) {
      throw new SunatSoapException('Falta el contenido del ZIP en base64', HttpStatus.BAD_REQUEST);
    }
    if (!fileNameWithoutExt) {
      throw new SunatSoapException('Falta el nombre del ZIP a enviar', HttpStatus.BAD_REQUEST);
    }
    if (!solUser || !solPassword) {
      throw new SunatSoapException(
        'Faltan credenciales SOL de SUNAT (edi_provider_username / edi_provider_password)',
        HttpStatus.BAD_REQUEST,
      );
    }

    const endpoint = this.resolveEndpoint(testEnv);
    const fullSolUser = this.resolveSolUsername(ruc, solUser);
    const soapBody = this.buildSendBillEnvelope(fileNameWithoutExt, zipBase64);

    let data: unknown;
    let status: number;
    let statusText: string;

    try {
      const response = await axios.post(endpoint, soapBody, {
        headers: {
          'Content-Type': 'text/xml; charset=utf-8',
          Authorization:
            'Basic ' + Buffer.from(`${fullSolUser}:${solPassword}`).toString('base64'),
        },
        timeout: 30_000,
        validateStatus: () => true,
      });
      data = response.data;
      status = response.status;
      statusText = response.statusText;
    } catch (err: any) {
      const responseData =
        typeof err?.response?.data === 'string'
          ? err.response.data
          : String(err?.response?.data || '');
      const parsedBody = this.parseSoapBody(responseData);
      if (parsedBody?.Fault) {
        throw this.buildFaultException({
          body: parsedBody,
          status: err?.response?.status,
          statusText: err?.response?.statusText,
          soapBody,
        });
      }

      throw new SunatSoapException(
        `No se pudo conectar con SUNAT (${endpoint}): ${err?.message || 'Error de red'}`,
        HttpStatus.BAD_GATEWAY,
        {
          sentSoap: soapBody,
          details: err?.response?.status
            ? {
                httpStatus: err.response.status,
                httpStatusText: err.response.statusText,
                responseSnippet: responseData.slice(0, 2000),
              }
            : undefined,
        },
      );
    }

    const rawText = typeof data === 'string' ? data : String(data || '');
    const body = this.parseSoapBody(rawText);

    if (!body) {
      throw new SunatSoapException(
        'Respuesta SOAP de SUNAT inválida o vacía',
        HttpStatus.BAD_GATEWAY,
        {
          sentSoap: soapBody,
          details: {
            httpStatus: status,
            httpStatusText: statusText,
            responseSnippet: rawText.slice(0, 2000),
          },
        },
      );
    }

    if (body.Fault) {
      throw this.buildFaultException({ body, status, statusText, soapBody });
    }

    if (Number(status) >= 400) {
      throw new SunatSoapException(
        `SUNAT devolvió HTTP ${status}${statusText ? ` ${statusText}` : ''}`,
        HttpStatus.BAD_GATEWAY,
        {
          sentSoap: soapBody,
          details: {
            httpStatus: status,
            httpStatusText: statusText,
            responseSnippet: rawText.slice(0, 2000),
          },
        },
      );
    }

    const cdrBase64 = body.sendBillResponse?.applicationResponse;
    if (!cdrBase64 || typeof cdrBase64 !== 'string') {
      throw new SunatSoapException(
        'SUNAT no devolvió el CDR esperado (applicationResponse)',
        HttpStatus.BAD_GATEWAY,
        { sentSoap: soapBody },
      );
    }

    return cdrBase64;
  }

  parseCdrZip(cdrBase64: string): SunatCdrResult {
    if (!cdrBase64) {
      return {
        success: false,
        message: 'No se recibió el CDR en base64',
        date: new Date().toISOString(),
      };
    }

    const zipBuffer = Buffer.from(cdrBase64, 'base64');
    const zip = new AdmZip(zipBuffer);
    const cdrEntry = zip
      .getEntries()
      .find((entry) => !entry.isDirectory && entry.entryName.toLowerCase().endsWith('.xml'));

    if (!cdrEntry) {
      return {
        success: false,
        message: 'El ZIP del CDR no contiene un archivo XML',
        date: new Date().toISOString(),
      };
    }

    const xmlContent = cdrEntry.getData().toString('utf8');
    const parsed = this.cdrParser.parse(xmlContent);
    const appResponse = parsed?.ApplicationResponse;

    if (!appResponse) {
      return {
        success: false,
        xmlFile: cdrEntry.entryName,
        xmlContent,
        message: 'No se encontró ApplicationResponse en el XML del CDR',
        date: new Date().toISOString(),
      };
    }

    const docResponse = appResponse.DocumentResponse || {};
    const responseNode = docResponse.Response || {};
    const responseCode =
      responseNode.ResponseCode !== undefined ? String(responseNode.ResponseCode) : '';
    const description =
      responseNode.Description !== undefined ? String(responseNode.Description) : '';

    const rawNotes = appResponse.Note;
    const notes: string[] = Array.isArray(rawNotes)
      ? rawNotes.map((n) => String(n))
      : rawNotes !== undefined && rawNotes !== null
        ? [String(rawNotes)]
        : [];

    return {
      success: true,
      xmlFile: cdrEntry.entryName,
      xmlContent,
      responseCode,
      description,
      notes,
      date: new Date().toISOString(),
    };
  }

  private buildSendBillEnvelope(fileNameWithoutExt: string, zipBase64: string): string {
    return [
      '<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ser="http://service.sunat.gob.pe">',
      '  <soapenv:Header/>',
      '  <soapenv:Body>',
      '    <ser:sendBill>',
      `      <fileName>${fileNameWithoutExt}.zip</fileName>`,
      `      <contentFile>${zipBase64}</contentFile>`,
      '    </ser:sendBill>',
      '  </soapenv:Body>',
      '</soapenv:Envelope>',
    ].join('\n');
  }

  private parseSoapBody(xmlLike: string): any | null {
    if (!xmlLike || typeof xmlLike !== 'string') return null;
    try {
      const parsed = this.soapParser.parse(xmlLike);
      return parsed?.Envelope?.Body || null;
    } catch {
      return null;
    }
  }

  private buildFaultException(params: {
    body: any;
    status?: number;
    statusText?: string;
    soapBody: string;
  }): SunatSoapException {
    const { faultcode, faultstring } = params.body?.Fault || {};
    const rawFaultcode = String(faultcode || 'SIN_CODIGO');
    const rawFaultstring = String(faultstring || 'SIN_DESCRIPCION');

    const codeMatch =
      /Client[.:]?\s*(\d+)/i.exec(rawFaultcode) ||
      /Client\s*-\s*(\d+)/i.exec(rawFaultcode) ||
      /(\d{4})/.exec(rawFaultcode);
    const parsedCode = codeMatch?.[1] || 'SIN_CODIGO';

    return new SunatSoapException(
      `SUNAT devolvió un error: ${rawFaultcode} - ${rawFaultstring}`,
      HttpStatus.BAD_REQUEST,
      {
        sunatCode: parsedCode,
        sentSoap: params.soapBody,
        details: {
          sunatCode: parsedCode,
          faultcode: rawFaultcode,
          faultstring: rawFaultstring,
          httpStatus: params.status,
          httpStatusText: params.statusText,
        },
      },
    );
  }
}
