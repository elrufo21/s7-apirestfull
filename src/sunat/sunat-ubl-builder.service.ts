import { Injectable } from '@nestjs/common';
import { create } from 'xmlbuilder2';
import type {
  SunatDocumentData,
  SunatItemData,
  SunatTaxSubtotal,
} from './sunat-direct.types';

const COMMON_NAMESPACES = {
  'xmlns:cac': 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
  'xmlns:cbc': 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
  'xmlns:ccts': 'urn:un:unece:uncefact:documentation:2',
  'xmlns:ds': 'http://www.w3.org/2000/09/xmldsig#',
  'xmlns:ext': 'urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2',
  'xmlns:qdt': 'urn:oasis:names:specification:ubl:schema:xsd:QualifiedDatatypes-2',
  'xmlns:udt': 'urn:un:unece:uncefact:data:specification:UnqualifiedDataTypesSchemaModule:2',
  'xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
};

function money(val: number): string {
  return (Math.round((Number(val || 0) + Number.EPSILON) * 100) / 100).toFixed(2);
}

function qtyStr(val: number): string {
  const num = Number(val || 0);
  return Number.isInteger(num) ? String(num) : num.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

function unitPriceStr(val: number): string {
  const num = Number(val || 0);
  return (Math.round((num + Number.EPSILON) * 10000) / 10000).toString();
}

@Injectable()
export class SunatUblBuilderService {
  buildXml(docData: SunatDocumentData): string {
    switch (docData.docTypeCode) {
      case '01':
      case '03':
        return this.buildInvoiceOrBoleta(docData);
      case '07':
        return this.buildCreditNote(docData);
      case '08':
        return this.buildDebitNote(docData);
      default:
        throw new Error(`Tipo de documento SUNAT no soportado: ${docData.docTypeCode}`);
    }
  }

  private buildInvoiceOrBoleta(data: SunatDocumentData): string {
    const doc = create({ version: '1.0', encoding: 'utf-8' });
    const root = doc.ele('Invoice', {
      xmlns: 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2',
      ...COMMON_NAMESPACES,
    });

    this.appendUblExtensions(root);
    this.appendHeaderCommon(root, data, true);

    root
      .ele('cbc:InvoiceTypeCode', {
        listAgencyName: 'PE:SUNAT',
        listName: 'Tipo de Documento',
        listURI: 'urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo01',
        listID: data.operationTypeCode,
        name: 'Tipo de Operacion',
      })
      .txt(data.docTypeCode);

    if (data.legendAmountInWords) {
      root.ele('cbc:Note', { languageLocaleID: '1000' }).txt(data.legendAmountInWords);
    }

    root
      .ele('cbc:DocumentCurrencyCode', {
        listID: 'ISO 4217 Alpha',
        listName: 'Currency',
        listAgencyName: 'United Nations Economic Commission for Europe',
      })
      .txt(data.currencyCode);

    root.ele('cbc:LineCountNumeric').txt(String(data.items.length));

    this.appendSignature(root, data);
    this.appendSupplierParty(root, data);
    this.appendCustomerParty(root, data);

    for (const term of data.paymentTerms) {
      const node = root.ele('cac:PaymentTerms');
      node.ele('cbc:ID').txt('FormaPago');
      node.ele('cbc:PaymentMeansID').txt(term.paymentMeansId);
      if (term.amount !== undefined) {
        node.ele('cbc:Amount', { currencyID: data.currencyCode }).txt(money(term.amount));
      }
      if (term.paymentDueDate) {
        node.ele('cbc:PaymentDueDate').txt(term.paymentDueDate);
      }
    }

    this.appendTaxTotal(root, data.totalTaxAmount, data.taxSubtotals, data.currencyCode);

    const legal = root.ele('cac:LegalMonetaryTotal');
    legal
      .ele('cbc:LineExtensionAmount', { currencyID: data.currencyCode })
      .txt(money(data.lineExtensionAmount));
    legal
      .ele('cbc:TaxInclusiveAmount', { currencyID: data.currencyCode })
      .txt(money(data.taxInclusiveAmount));
    legal
      .ele('cbc:PayableAmount', { currencyID: data.currencyCode })
      .txt(money(data.payableAmount));

    for (const item of data.items) {
      this.appendLine(root, item, data.currencyCode, 'cac:InvoiceLine', 'cbc:InvoicedQuantity');
    }

    return root.end({ prettyPrint: true, indent: '    ' });
  }

  private buildCreditNote(data: SunatDocumentData): string {
    if (!data.reference) {
      throw new Error('La Nota de Crédito requiere documento de referencia (reference).');
    }

    const doc = create({ version: '1.0', encoding: 'utf-8' });
    const root = doc.ele('CreditNote', {
      xmlns: 'urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2',
      ...COMMON_NAMESPACES,
    });

    this.appendUblExtensions(root);
    this.appendHeaderCommon(root, data, false);

    root
      .ele('cbc:DocumentCurrencyCode', {
        listID: 'ISO 4217 Alpha',
        listName: 'Currency',
        listAgencyName: 'United Nations Economic Commission for Europe',
      })
      .txt(data.currencyCode);

    this.appendReferences(root, data);
    this.appendSignature(root, data);
    this.appendSupplierParty(root, data);
    this.appendCustomerParty(root, data);
    this.appendTaxTotal(root, data.totalTaxAmount, data.taxSubtotals, data.currencyCode);

    const legal = root.ele('cac:LegalMonetaryTotal');
    legal
      .ele('cbc:PayableAmount', { currencyID: data.currencyCode })
      .txt(money(data.payableAmount));

    for (const item of data.items) {
      this.appendLine(root, item, data.currencyCode, 'cac:CreditNoteLine', 'cbc:CreditedQuantity');
    }

    return root.end({ prettyPrint: true, indent: '    ' });
  }

  private buildDebitNote(data: SunatDocumentData): string {
    if (!data.reference) {
      throw new Error('La Nota de Débito requiere documento de referencia (reference).');
    }

    const doc = create({ version: '1.0', encoding: 'utf-8' });
    const root = doc.ele('DebitNote', {
      xmlns: 'urn:oasis:names:specification:ubl:schema:xsd:DebitNote-2',
      ...COMMON_NAMESPACES,
    });

    this.appendUblExtensions(root);
    this.appendHeaderCommon(root, data, false);

    root
      .ele('cbc:DocumentCurrencyCode', {
        listID: 'ISO 4217 Alpha',
        listName: 'Currency',
        listAgencyName: 'United Nations Economic Commission for Europe',
      })
      .txt(data.currencyCode);

    this.appendReferences(root, data);
    this.appendSignature(root, data);
    this.appendSupplierParty(root, data);
    this.appendCustomerParty(root, data);
    this.appendTaxTotal(root, data.totalTaxAmount, data.taxSubtotals, data.currencyCode);

    const requested = root.ele('cac:RequestedMonetaryTotal');
    requested
      .ele('cbc:PayableAmount', { currencyID: data.currencyCode })
      .txt(money(data.payableAmount));

    for (const item of data.items) {
      this.appendLine(root, item, data.currencyCode, 'cac:DebitNoteLine', 'cbc:DebitedQuantity');
    }

    return root.end({ prettyPrint: true, indent: '    ' });
  }

  private appendUblExtensions(root: any): void {
    root
      .ele('ext:UBLExtensions')
      .ele('ext:UBLExtension')
      .ele('ext:ExtensionContent');
  }

  private appendHeaderCommon(root: any, data: SunatDocumentData, includeProfileAndDue: boolean): void {
    root.ele('cbc:UBLVersionID').txt('2.1');
    root
      .ele('cbc:CustomizationID', { schemeAgencyName: 'PE:SUNAT' })
      .txt('2.0');

    if (includeProfileAndDue) {
      root
        .ele('cbc:ProfileID', {
          schemeName: 'Tipo de Operacion',
          schemeAgencyName: 'PE:SUNAT',
          schemeURI: 'urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo17',
        })
        .txt(data.operationTypeCode);
    }

    root.ele('cbc:ID').txt(data.documentId);
    root.ele('cbc:IssueDate').txt(data.issueDate);
    root.ele('cbc:IssueTime').txt(data.issueTime);

    if (includeProfileAndDue && data.dueDate) {
      root.ele('cbc:DueDate').txt(data.dueDate);
    }
  }

  private appendReferences(root: any, data: SunatDocumentData): void {
    const ref = data.reference!;
    const discrepancy = root.ele('cac:DiscrepancyResponse');
    discrepancy.ele('cbc:ReferenceID').txt(ref.documentId);
    discrepancy.ele('cbc:ResponseCode').txt(ref.reasonCode);
    discrepancy.ele('cbc:Description').txt(ref.reasonDescription);

    const billingRef = root.ele('cac:BillingReference');
    const invoiceDocRef = billingRef.ele('cac:InvoiceDocumentReference');
    invoiceDocRef.ele('cbc:ID').txt(ref.documentId);
    invoiceDocRef.ele('cbc:DocumentTypeCode').txt(ref.documentTypeCode);
  }

  private appendSignature(root: any, data: SunatDocumentData): void {
    const signature = root.ele('cac:Signature');
    signature.ele('cbc:ID').txt(data.documentId);

    const signatoryParty = signature.ele('cac:SignatoryParty');
    signatoryParty.ele('cac:PartyIdentification').ele('cbc:ID').txt(data.emisor.ruc);
    signatoryParty.ele('cac:PartyName').ele('cbc:Name').txt(data.emisor.razonSocial);

    const digitalAttachment = signature.ele('cac:DigitalSignatureAttachment');
    digitalAttachment.ele('cac:ExternalReference').ele('cbc:URI').txt('#SignatureSP');
  }

  private appendSupplierParty(root: any, data: SunatDocumentData): void {
    const { emisor } = data;
    const party = root.ele('cac:AccountingSupplierParty').ele('cac:Party');

    party
      .ele('cac:PartyIdentification')
      .ele('cbc:ID', {
        schemeID: '6',
        schemeName: 'Documento de Identidad',
        schemeAgencyName: 'PE:SUNAT',
        schemeURI: 'urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo06',
      })
      .txt(emisor.ruc);

    party
      .ele('cac:PartyName')
      .ele('cbc:Name')
      .txt(emisor.nombreComercial || emisor.razonSocial);

    const legalEntity = party.ele('cac:PartyLegalEntity');
    legalEntity.ele('cbc:RegistrationName').txt(emisor.razonSocial);

    const addr = legalEntity.ele('cac:RegistrationAddress');
    if (emisor.address.ubigeo) {
      addr
        .ele('cbc:ID', {
          schemeName: 'Ubigeos',
          schemeAgencyName: 'PE:INEI',
        })
        .txt(emisor.address.ubigeo);
    }
    addr
      .ele('cbc:AddressTypeCode', {
        listAgencyName: 'PE:SUNAT',
        listName: 'Establecimientos anexos',
      })
      .txt(emisor.address.addressTypeCode || '0000');

    if (emisor.address.cityName) {
      addr.ele('cbc:CityName').txt(emisor.address.cityName);
    }
    if (emisor.address.countrySubentity) {
      addr.ele('cbc:CountrySubentity').txt(emisor.address.countrySubentity);
    }
    if (emisor.address.district) {
      addr.ele('cbc:District').txt(emisor.address.district);
    }
    addr.ele('cac:AddressLine').ele('cbc:Line').txt(emisor.address.line);
    addr
      .ele('cac:Country')
      .ele('cbc:IdentificationCode', {
        listID: 'ISO 3166-1',
        listAgencyName: 'United Nations Economic Commission for Europe',
        listName: 'Country',
      })
      .txt(emisor.address.countryCode || 'PE');
  }

  private appendCustomerParty(root: any, data: SunatDocumentData): void {
    const { cliente } = data;
    const party = root.ele('cac:AccountingCustomerParty').ele('cac:Party');

    party
      .ele('cac:PartyIdentification')
      .ele('cbc:ID', {
        schemeID: cliente.docTypeCode,
        schemeName: 'Documento de Identidad',
        schemeAgencyName: 'PE:SUNAT',
        schemeURI: 'urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo06',
      })
      .txt(cliente.docNumber);

    const legalEntity = party.ele('cac:PartyLegalEntity');
    legalEntity.ele('cbc:RegistrationName').txt(cliente.razonSocial);

    if (cliente.address?.line) {
      const addr = legalEntity.ele('cac:RegistrationAddress');
      if (cliente.address.ubigeo) {
        addr
          .ele('cbc:ID', { schemeName: 'Ubigeos', schemeAgencyName: 'PE:INEI' })
          .txt(cliente.address.ubigeo);
      }
      if (cliente.address.cityName) {
        addr.ele('cbc:CityName').txt(cliente.address.cityName);
      }
      if (cliente.address.countrySubentity) {
        addr.ele('cbc:CountrySubentity').txt(cliente.address.countrySubentity);
      }
      if (cliente.address.district) {
        addr.ele('cbc:District').txt(cliente.address.district);
      }
      addr.ele('cac:AddressLine').ele('cbc:Line').txt(cliente.address.line);
      addr
        .ele('cac:Country')
        .ele('cbc:IdentificationCode', {
          listID: 'ISO 3166-1',
          listAgencyName: 'United Nations Economic Commission for Europe',
          listName: 'Country',
        })
        .txt(cliente.address.countryCode || 'PE');
    }
  }

  private appendTaxTotal(
    parent: any,
    totalTaxAmount: number,
    subtotals: SunatTaxSubtotal[],
    currencyCode: string,
  ): void {
    const taxTotal = parent.ele('cac:TaxTotal');
    taxTotal.ele('cbc:TaxAmount', { currencyID: currencyCode }).txt(money(totalTaxAmount));

    for (const sub of subtotals) {
      const subNode = taxTotal.ele('cac:TaxSubtotal');
      subNode
        .ele('cbc:TaxableAmount', { currencyID: currencyCode })
        .txt(money(sub.taxableAmount));
      subNode
        .ele('cbc:TaxAmount', { currencyID: currencyCode })
        .txt(money(sub.taxAmount));

      const cat = subNode.ele('cac:TaxCategory');
      cat
        .ele('cbc:ID', {
          schemeID: 'UN/ECE 5305',
          schemeName: 'Tax Category Identifier',
          schemeAgencyName: 'United Nations Economic Commission for Europe',
        })
        .txt(sub.taxCategoryId);

      if (sub.percent !== undefined) {
        cat.ele('cbc:Percent').txt(String(sub.percent));
      }
      if (sub.taxExemptionReasonCode) {
        cat
          .ele('cbc:TaxExemptionReasonCode', {
            listAgencyName: 'PE:SUNAT',
            listName: 'Afectacion del IGV',
            listURI: 'urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo07',
          })
          .txt(sub.taxExemptionReasonCode);
      }

      const scheme = cat.ele('cac:TaxScheme');
      scheme
        .ele('cbc:ID', {
          schemeID: 'UN/ECE 5153',
          schemeName: 'Codigo de tributos',
          schemeAgencyName: 'PE:SUNAT',
        })
        .txt(sub.taxSchemeId);
      scheme.ele('cbc:Name').txt(sub.taxSchemeName);
      scheme.ele('cbc:TaxTypeCode').txt(sub.taxTypeCode);
    }
  }

  private appendLine(
    root: any,
    item: SunatItemData,
    currencyCode: string,
    lineTag: string,
    quantityTag: string,
  ): void {
    const line = root.ele(lineTag);
    line.ele('cbc:ID').txt(item.id);
    line
      .ele(quantityTag, {
        unitCode: item.unitCode,
        unitCodeListID: 'UN/ECE rec 20',
        unitCodeListAgencyName: 'United Nations Economic Commission for Europe',
      })
      .txt(qtyStr(item.quantity));

    line
      .ele('cbc:LineExtensionAmount', { currencyID: currencyCode })
      .txt(money(item.lineExtensionAmount));

    const pricingRef = line
      .ele('cac:PricingReference')
      .ele('cac:AlternativeConditionPrice');
    pricingRef
      .ele('cbc:PriceAmount', { currencyID: currencyCode })
      .txt(unitPriceStr(item.unitPriceWithTax));
    pricingRef
      .ele('cbc:PriceTypeCode', {
        listName: 'Tipo de Precio',
        listAgencyName: 'PE:SUNAT',
        listURI: 'urn:pe:gob:sunat:cpe:see:gem:catalogos:catalogo16',
      })
      .txt(item.priceTypeCode);

    this.appendTaxTotal(line, item.taxAmount, item.taxSubtotals, currencyCode);

    const itemNode = line.ele('cac:Item');
    itemNode.ele('cbc:Description').txt(item.description);
    if (item.sellersItemId) {
      itemNode.ele('cac:SellersItemIdentification').ele('cbc:ID').txt(item.sellersItemId);
    }
    if (item.classificationCode) {
      itemNode
        .ele('cac:CommodityClassification')
        .ele('cbc:ItemClassificationCode', {
          listID: 'UNSPSC',
          listAgencyName: 'GS1 US',
          listName: 'Item Classification',
        })
        .txt(item.classificationCode);
    }

    line
      .ele('cac:Price')
      .ele('cbc:PriceAmount', { currencyID: currencyCode })
      .txt(unitPriceStr(item.unitPriceNoTax));
  }
}
