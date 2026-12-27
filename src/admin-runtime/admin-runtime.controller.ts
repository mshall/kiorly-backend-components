import { Controller, Get, Header } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Roles } from '../common/auth';
import { AdminRuntimeService } from './admin-runtime.service';
import { DEPENDENCY_STATES, RUNTIME_DEPENDENCIES } from './dependency-report';
import { AUTH_KEY_STATES } from './runtime-status';
import { RUNTIME_READ_SEATS } from './runtime-permission';

class ArtifactDto { @ApiProperty({ nullable: true, type: String }) id!: string | null }
class FlagSnapshotDto {
  @ApiProperty({ enum: ['unknown', 'loaded'] }) state!: string;
  @ApiProperty({ nullable: true, type: String }) id!: string | null;
  @ApiProperty({ nullable: true, type: Number }) ageSeconds!: number | null;
}
class AuthKeysDto {
  @ApiProperty({ enum: ['unknown', ...AUTH_KEY_STATES] }) state!: string;
  @ApiProperty({ nullable: true, type: Number }) ageSeconds!: number | null;
}
class SchemaDto {
  @ApiProperty({ enum: ['unknown', 'match', 'mismatch'] }) state!: string;
  @ApiProperty({ nullable: true, type: String }) expected!: string | null;
  @ApiProperty({ nullable: true, type: String }) seen!: string | null;
}
class RuntimeStatusDto {
  @ApiProperty() role!: string;
  @ApiProperty({ type: ArtifactDto }) artifact!: ArtifactDto;
  @ApiProperty() uptimeSeconds!: number;
  @ApiProperty({ type: FlagSnapshotDto }) flagSnapshot!: FlagSnapshotDto;
  @ApiProperty({ type: AuthKeysDto }) authKeys!: AuthKeysDto;
  @ApiProperty({ type: SchemaDto }) schema!: SchemaDto;
}
class PeerArtifactDto {
  @ApiProperty({ nullable: true, type: String }) role!: string | null;
  @ApiProperty({ nullable: true, type: String }) artifactId!: string | null;
}
class DependencyRowDto {
  @ApiProperty({ enum: RUNTIME_DEPENDENCIES }) dependency!: string;
  @ApiProperty({ enum: DEPENDENCY_STATES }) state!: string;
  @ApiProperty({ nullable: true, type: String }) source!: string | null;
  @ApiProperty({ nullable: true, type: String, format: 'date-time' }) observedAt!: string | null;
  @ApiProperty({ nullable: true, type: Number }) ageSeconds!: number | null;
  @ApiProperty({ nullable: true, type: String, format: 'date-time' }) lastOkAt!: string | null;
  @ApiPropertyOptional({ nullable: true, type: PeerArtifactDto }) peerArtifact!: PeerArtifactDto | null;
  @ApiProperty({ nullable: true, enum: ['full', 'partial'] }) completeness!: string | null;
}
class DependencyReportDto { @ApiProperty({ type: DependencyRowDto, isArray: true }) dependencies!: DependencyRowDto[] }

/**
 * Admin runtime endpoints (ADMIN runtime design 3.1, 3.3, 3.5). Authenticated, permission `runtime.read` (platform owner seats only), classified GLOBAL in the
 * route classification. Both answer from state read in the background or at boot; neither contacts a peer. Answers are `no-store`: they carry release identity.
 */
@ApiTags('admin-runtime')
@Controller('admin/runtime')
export class AdminRuntimeController {
  constructor(private readonly runtime: AdminRuntimeService) {}

  @Roles(...RUNTIME_READ_SEATS) @Get('status') @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Which release is this process (permission runtime.read)' })
  @ApiOkResponse({ type: RuntimeStatusDto })
  status() { return this.runtime.status(); }

  @Roles(...RUNTIME_READ_SEATS) @Get('dependencies') @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Last probe result per dependency; never probes at request time (permission runtime.read)' })
  @ApiOkResponse({ type: DependencyReportDto })
  dependencies() { return this.runtime.dependencies(); }
}
