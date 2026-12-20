import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { INTEGRATIONS } from '../common/providers/integration-registry';
import { PrismaService } from '../prisma/prisma.service';
import { DEVICE_LEVELS, INTEGRATION_PROOF_LEVELS, deviceLevel, integrationStatus } from './qualification-core';
import type { QualificationDeviceBody, EvidenceBody, QualificationProfileBody } from './qualification.dto';

@Injectable()
export class QualificationService {
  constructor(private readonly prisma: PrismaService) {}

  async overview() {
    const [devices, profiles, evidence] = await Promise.all([
      this.prisma.deviceModel.findMany({ orderBy: [{ category: 'asc' }, { manufacturer: 'asc' }, { model: 'asc' }] }),
      this.prisma.integrationProfile.findMany(),
      this.prisma.qualificationEvidence.findMany({ orderBy: { recordedAt: 'desc' } }),
    ]);
    const proofs = (kind: string, ref: string) => evidence.filter((e) => e.subjectKind === kind && e.subjectRef === ref);
    return {
      devices: devices.map((d) => ({ ...d, level: deviceLevel(proofs('DEVICE', d.id)), evidence: proofs('DEVICE', d.id) })),
      integrations: INTEGRATIONS.map((i) => {
        const mine = proofs('INTEGRATION', i.key);
        const profile = profiles.find((p) => p.integrationKey === i.key);
        return {
          key: i.key, group: i.group, label: i.label, observable: i.observable,
          status: integrationStatus(i.modeOf(process.env), i.problems(process.env).length, mine),
          owner: profile?.ownerRef ?? null, knownLimitations: profile?.knownLimitations ?? null, evidence: mine,
        };
      }),
    };
  }

  async addDevice(actor: string, b: QualificationDeviceBody) {
    try {
      return await this.prisma.deviceModel.create({ data: { id: `kx_dev_${randomUUID()}`, ...b, firmware: b.firmware ?? '', capabilities: b.capabilities ?? [], productVersions: b.productVersions ?? [], createdBy: actor } });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw conflict('DEVICE_EXISTS', 'that device model and firmware is already registered');
      throw e;
    }
  }

  async setProfile(actor: string, key: string, b: QualificationProfileBody) {
    this.integration(key);
    const data = { ownerRef: b.ownerRef, knownLimitations: b.knownLimitations ?? null, updatedBy: actor };
    return this.prisma.integrationProfile.upsert({ where: { integrationKey: key }, create: { integrationKey: key, ...data }, update: data });
  }

  async record(actor: string, b: EvidenceBody) {
    const ladder: readonly string[] = b.subjectKind === 'DEVICE' ? DEVICE_LEVELS : INTEGRATION_PROOF_LEVELS;
    if (!ladder.includes(b.level)) throw badRequest('LEVEL_INVALID', `level must be one of ${ladder.join(', ')}`);
    if (b.subjectKind === 'INTEGRATION') this.integration(b.subjectRef);
    else if (!(await this.prisma.deviceModel.findUnique({ where: { id: b.subjectRef } }))) throw notFound('DEVICE_NOT_FOUND', 'device not found');
    return this.prisma.qualificationEvidence.create({ data: { id: `kx_qe_${randomUUID()}`, ...b, recordedBy: actor } });
  }

  async approve(actor: string, id: string) {
    const row = await this.row(id);
    if (row.recordedBy === actor) throw forbidden('SECOND_PERSON_REQUIRED', 'someone other than the recorder must approve');
    const n = await this.prisma.qualificationEvidence.updateMany({ where: { id, approvedAt: null, revokedAt: null }, data: { approvedBy: actor, approvedAt: new Date() } });
    if (!n.count) throw conflict('EVIDENCE_ALREADY_DECIDED', 'already approved or revoked');
    return this.row(id);
  }

  async revoke(actor: string, id: string) {
    await this.row(id);
    const n = await this.prisma.qualificationEvidence.updateMany({ where: { id, revokedAt: null }, data: { revokedBy: actor, revokedAt: new Date() } });
    if (!n.count) throw conflict('EVIDENCE_ALREADY_DECIDED', 'already revoked');
    return this.row(id);
  }

  private integration(key: string) {
    if (!INTEGRATIONS.some((i) => i.key === key)) throw notFound('INTEGRATION_NOT_FOUND', 'unknown integration');
  }
  private async row(id: string) {
    const row = await this.prisma.qualificationEvidence.findUnique({ where: { id } });
    if (!row) throw notFound('EVIDENCE_NOT_FOUND', 'evidence not found');
    return row;
  }
}
