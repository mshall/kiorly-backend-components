import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth.controller';
import { AuthSessionService } from './auth-session.service';
import { FinanceScopeGuard } from './finance-scope.guard';
import { JwtAuthGuard } from './jwt-auth.guard';
import { TOKEN_VERIFIER, tokenVerifierProvider } from './token-verifier';

@Global()
@Module({
  controllers: [AuthController],
  // FinanceScopeGuard reads req.user, so it must stay registered after JwtAuthGuard.
  providers: [AuthSessionService, tokenVerifierProvider, { provide: APP_GUARD, useClass: JwtAuthGuard }, { provide: APP_GUARD, useClass: FinanceScopeGuard }],
  exports: [AuthSessionService, TOKEN_VERIFIER],
})
export class AuthModule {}
