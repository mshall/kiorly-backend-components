import { Global, Module } from '@nestjs/common';
import { PASSPORT_KEYS, PassportKeysGuard, passportKeysFactory } from './passport-keys';
import { PassportController } from './passport.controller';
import { PassportPartnerAuthService } from './passport-partner-auth.service';
import { PassportPartnerController } from './passport-partner.controller';
import { PassportRedeemService } from './passport-redeem.service';
import { PassportService } from './passport.service';

@Global()
@Module({
  controllers: [PassportController, PassportPartnerController],
  providers: [{ provide: PASSPORT_KEYS, useFactory: passportKeysFactory }, PassportKeysGuard, PassportService, PassportPartnerAuthService, PassportRedeemService],
  exports: [PassportService, PassportPartnerAuthService, PassportRedeemService],
})
export class PassportModule {}
