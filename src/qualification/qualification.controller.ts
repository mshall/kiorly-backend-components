import { Body, Controller, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles, StepUp } from '../common/auth';
import { QualificationDeviceBody, EvidenceBody, QualificationProfileBody } from './qualification.dto';
import { QualificationService } from './qualification.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
const WRITE = ['super_admin', 'ops_admin'];

@ApiTags('qualification')
@ApiBearerAuth()
@Controller('admin/qualification')
export class QualificationController {
  constructor(private readonly svc: QualificationService) {}

  @Roles(...WRITE, 'support') @Get() @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Devices and integrations with the level each is proven to (V4.3 sections 89-90)' })
  overview() { return this.svc.overview(); }

  @Roles(...WRITE) @Post('devices') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Register a device model; it starts UNVERIFIED' })
  addDevice(@CurrentUser() u: AuthUser, @Body() b: QualificationDeviceBody) { return this.svc.addDevice(u.sub, b); }

  @Roles(...WRITE) @Put('integrations/:key') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Set the owner and known limitations of an integration' })
  profile(@CurrentUser() u: AuthUser, @Param('key') key: string, @Body() b: QualificationProfileBody) { return this.svc.setProfile(u.sub, key, b); }

  @Roles(...WRITE) @Post('evidence') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Record a piece of proof; it counts only after a second person approves it' })
  record(@CurrentUser() u: AuthUser, @Body() b: EvidenceBody) { return this.svc.record(u.sub, b); }

  @Roles(...WRITE) @StepUp() @Post('evidence/:id/approve') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Approve recorded proof (not your own)' })
  approve(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.approve(u.sub, id); }

  @Roles(...WRITE) @Post('evidence/:id/revoke') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Withdraw proof; the level drops immediately' })
  revoke(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.revoke(u.sub, id); }
}
