import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Min,
  ValidateNested,
} from 'class-validator';
import { CpeAddressDto } from './register-issuer.dto';

export class CpeCredentialsDto {
  @IsString()
  @IsNotEmpty()
  solUser!: string;

  @IsString()
  @IsNotEmpty()
  solPassword!: string;

  @IsString()
  @IsNotEmpty()
  certificateBase64!: string;

  @IsString()
  @IsNotEmpty()
  certificatePassword!: string;
}

export class CpeCompanyDto {
  @IsString()
  @Matches(/^\d{11}$/, { message: 'company.ruc debe tener 11 dígitos' })
  ruc!: string;

  @IsString()
  @IsNotEmpty()
  razonSocial!: string;

  @IsOptional()
  @IsString()
  nombreComercial?: string;

  @ValidateNested()
  @Type(() => CpeAddressDto)
  address!: CpeAddressDto;
}

export class CpeClientAddressDto {
  @IsOptional()
  @IsString()
  ubigeo?: string;

  @IsOptional()
  @IsString()
  ubigueo?: string;

  @IsOptional()
  @IsString()
  departamento?: string;

  @IsOptional()
  @IsString()
  provincia?: string;

  @IsOptional()
  @IsString()
  distrito?: string;

  @IsOptional()
  @IsString()
  direccion?: string;

  @IsOptional()
  @IsString()
  codigoPais?: string;
}

export class CpeClientDto {
  @IsString()
  @IsNotEmpty()
  tipoDoc!: string; // Catálogo 06: '6', '1', '4', '7', '0', '-'

  @IsString()
  @IsNotEmpty()
  numDoc!: string;

  @IsString()
  @IsNotEmpty()
  rznSocial!: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => CpeClientAddressDto)
  address?: CpeClientAddressDto;
}

export class CpeCuotaDto {
  @IsNumber()
  @Min(0)
  monto!: number;

  @IsString()
  @IsNotEmpty()
  fechaPago!: string;
}

export class CpeFormaPagoDto {
  @IsOptional()
  @IsString()
  moneda?: string;

  @IsIn(['Contado', 'Credito'])
  tipo!: 'Contado' | 'Credito';

  @IsOptional()
  @IsNumber()
  @Min(0)
  monto?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CpeCuotaDto)
  cuotas?: CpeCuotaDto[];
}

export class CpeReferenceDto {
  @IsIn(['01', '03'])
  tipDocAfectado!: '01' | '03';

  @IsString()
  @IsNotEmpty()
  numDocAfectado!: string; // ej. F001-00000001

  @IsString()
  @IsNotEmpty()
  codMotivo!: string; // Catálogo 09 / 10

  @IsString()
  @IsNotEmpty()
  desMotivo!: string;
}

export class CpeDocumentHeaderDto {
  @IsIn(['01', '03', '07', '08'])
  tipoDoc!: '01' | '03' | '07' | '08';

  @IsOptional()
  @IsString()
  tipoOperacion?: string; // Catálogo 51, ej. '0101'

  @IsString()
  @Matches(/^[A-Z0-9]{4}$/i, { message: 'document.serie debe tener 4 caracteres alfanuméricos' })
  serie!: string;

  @IsString()
  @IsNotEmpty()
  correlativo!: string;

  @IsOptional()
  @IsString()
  fechaEmision?: string;

  @IsOptional()
  @IsString()
  fecVencimiento?: string;

  @IsOptional()
  @IsString()
  tipoMoneda?: string; // PEN, USD, EUR

  @IsOptional()
  @ValidateNested()
  @Type(() => CpeFormaPagoDto)
  formaPago?: CpeFormaPagoDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => CpeReferenceDto)
  reference?: CpeReferenceDto;
}

export class CpeDetailItemDto {
  @IsOptional()
  @IsString()
  codProducto?: string;

  @IsOptional()
  @IsString()
  codProdSunat?: string;

  @IsString()
  @IsNotEmpty()
  unidad!: string; // Catálogo 03: NIU, ZZ, KGM, etc.

  @IsString()
  @IsNotEmpty()
  descripcion!: string;

  @IsNumber()
  @Min(0.0001)
  cantidad!: number;

  @IsNumber()
  @Min(0)
  mtoValorUnitario!: number;

  @IsNumber()
  @Min(0)
  mtoValorVenta!: number;

  @IsNumber()
  @Min(0)
  mtoBaseIgv!: number;

  @IsNumber()
  @Min(0)
  porcentajeIgv!: number;

  @IsNumber()
  @Min(0)
  igv!: number;

  @IsString()
  @IsNotEmpty()
  tipAfeIgv!: string; // Catálogo 07: '10', '20', '30', '40', etc.

  @IsNumber()
  @Min(0)
  mtoPrecioUnitario!: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  isc?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  porcentajeIsc?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  mtoBaseIsc?: number;
}

export class CpeLegendDto {
  @IsString()
  @IsNotEmpty()
  code!: string;

  @IsString()
  @IsNotEmpty()
  value!: string;
}

export class EmitCpeDto {
  /** RUC del emisor registrado en cpe_issuers (si no se envía company+credentials) */
  @IsOptional()
  @IsString()
  @Matches(/^\d{11}$/, { message: 'ruc debe tener 11 dígitos' })
  ruc?: string;

  @IsOptional()
  @IsIn(['beta', 'production'])
  environment?: 'beta' | 'production';

  @IsOptional()
  @ValidateNested()
  @Type(() => CpeCredentialsDto)
  credentials?: CpeCredentialsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => CpeCompanyDto)
  company?: CpeCompanyDto;

  @ValidateNested()
  @Type(() => CpeClientDto)
  client!: CpeClientDto;

  @ValidateNested()
  @Type(() => CpeDocumentHeaderDto)
  document!: CpeDocumentHeaderDto;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CpeDetailItemDto)
  details!: CpeDetailItemDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CpeLegendDto)
  legends?: CpeLegendDto[];

  @IsOptional()
  @IsNumber()
  @Min(0)
  mtoImpVenta?: number;
}
