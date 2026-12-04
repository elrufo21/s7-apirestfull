import { Type } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  ValidateNested,
} from 'class-validator';

export class CpeAddressDto {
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

  @IsString()
  @IsNotEmpty()
  direccion!: string;

  @IsOptional()
  @IsString()
  codigoPais?: string;

  @IsOptional()
  @IsString()
  codLocal?: string;
}

export class RegisterIssuerDto {
  @IsString()
  @Matches(/^\d{11}$/, { message: 'ruc debe tener exactamente 11 dígitos' })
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

  @IsOptional()
  @IsIn(['beta', 'production'])
  environment?: 'beta' | 'production';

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
