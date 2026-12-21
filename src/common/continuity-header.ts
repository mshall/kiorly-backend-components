import { applyDecorators, createParamDecorator, ExecutionContext } from '@nestjs/common';
import { ApiHeader } from '@nestjs/swagger';

/**
 * The optional `X-Kx-Continuity` header (GRW-P4-A prompt id). Read through a custom decorator so the OpenAPI document does not infer a REQUIRED
 * header from `@Headers()` (the generated web and mobile clients then demanded it on every call); documented once as optional.
 */
export const ContinuityHeader = createParamDecorator((_: unknown, ctx: ExecutionContext): string | undefined => {
  const v = ctx.switchToHttp().getRequest<{ headers: Record<string, string | string[] | undefined> }>().headers['x-kx-continuity'];
  return Array.isArray(v) ? v[0] : v;
});
export const ApiContinuityHeader = () => applyDecorators(ApiHeader({ name: 'x-kx-continuity', required: false, description: 'Optional continuity prompt id (GRW-P4-A)' }));
