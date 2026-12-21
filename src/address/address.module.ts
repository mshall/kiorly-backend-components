import { Global, Module } from '@nestjs/common';
import { AddressController } from './address.controller';
import { AddressService } from './address.service';
import { ProvidersModule } from '../providers/providers-public';

@Global()
@Module({ imports: [ProvidersModule], controllers: [AddressController], providers: [AddressService], exports: [AddressService] })
export class AddressModule {}
