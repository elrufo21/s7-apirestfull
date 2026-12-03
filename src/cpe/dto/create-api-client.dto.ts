import { IsNotEmpty, IsString } from 'class-validator';

export class CreateApiClientDto {
  @IsString()
  @IsNotEmpty()
  name!: string;
}
