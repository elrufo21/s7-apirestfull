export type SunatDocTypeCode = '01' | '03' | '07' | '08';

export type SunatEnvironment = 'beta' | 'production';

export interface SunatAddressData {
  ubigeo?: string;
  addressTypeCode?: string;
  cityName?: string;
  countrySubentity?: string;
  district?: string;
  line: string;
  countryCode: string;
}

export interface SunatEmisorData {
  companyId: number;
  ruc: string;
  razonSocial: string;
  nombreComercial: string;
  address: SunatAddressData;
  solUser: string;
  solPassword: string;
  certificateBase64: string;
  certificatePassword: string;
  testEnv: boolean;
}

export interface SunatClienteData {
  docNumber: string;
  docTypeCode: string;
  razonSocial: string;
  nombreComercial?: string;
  address?: SunatAddressData;
}

export interface SunatTaxSubtotal {
  taxableAmount: number;
  taxAmount: number;
  percent?: number;
  taxCategoryId: string; // S, E, O, G
  taxExemptionReasonCode: string; // Catálogo 07 (10, 20, 30, 40, etc.)
  taxSchemeId: string; // Catálogo 05 (1000, 9997, 9998, 2000, 7152)
  taxSchemeName: string; // IGV, EXO, INA, ISC, ICBPER
  taxTypeCode: string; // VAT, FRE, EXC, OTH
}

export interface SunatItemData {
  id: string;
  quantity: number;
  unitCode: string;
  lineExtensionAmount: number;
  unitPriceNoTax: number;
  unitPriceWithTax: number;
  priceTypeCode: string; // '01' oneroso, '02' gratuito
  taxAmount: number;
  taxSubtotals: SunatTaxSubtotal[];
  description: string;
  sellersItemId?: string;
  classificationCode?: string;
}

export interface SunatPaymentTerm {
  paymentMeansId: 'Contado' | 'Credito' | string;
  amount?: number;
  paymentDueDate?: string;
}

export interface SunatReferenceDoc {
  documentId: string; // ej. F001-00000001
  documentTypeCode: string; // ej. '01' o '03'
  reasonCode: string; // Catálogo 09 (NC) o 10 (ND)
  reasonDescription: string;
}

export interface SunatDocumentData {
  docTypeCode: SunatDocTypeCode;
  operationTypeCode: string; // Catálogo 51 (ej. '0101')
  serie: string;
  correlativo: string; // 8 dígitos padded
  documentId: string; // SERIE-CORRELATIVO
  issueDate: string; // YYYY-MM-DD
  issueTime: string; // HH:mm:ss
  dueDate?: string; // YYYY-MM-DD
  currencyCode: string; // PEN, USD, EUR
  legendAmountInWords?: string;
  emisor: SunatEmisorData;
  cliente: SunatClienteData;
  paymentTerms: SunatPaymentTerm[];
  totalTaxAmount: number;
  taxSubtotals: SunatTaxSubtotal[];
  lineExtensionAmount: number;
  taxInclusiveAmount: number;
  payableAmount: number;
  items: SunatItemData[];
  reference?: SunatReferenceDoc;
}

export interface SunatCdrResult {
  success: boolean;
  xmlFile?: string;
  xmlContent?: string;
  responseCode?: string;
  description?: string;
  notes?: string[];
  date: string;
  message?: string;
}

export interface SunatDirectResponse {
  success: boolean;
  flow: 'sunat_direct';
  environment: SunatEnvironment;
  nombre: string;
  xml: string;
  zip: string;
  cdrBase64: string;
  cdr: SunatCdrResult;
  uploadResult: Record<string, unknown>;
  toDb: {
    xml_request: string;
    xml_response: string;
    code_sunat: string;
    description_sunat: string;
    date: string;
  };
}
