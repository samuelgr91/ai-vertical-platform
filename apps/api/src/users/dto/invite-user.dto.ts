import { IsEmail, IsIn, IsString } from 'class-validator';

export class InviteUserDto {
  @IsString()
  name: string;

  @IsEmail()
  email: string;

  @IsIn(['admin', 'operator'])
  role: 'admin' | 'operator';
}
