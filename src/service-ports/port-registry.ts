import { Injectable } from '@nestjs/common';
import { PortNotWiredError, type PortHandler, type PortName } from './port-contract';

/** Handlers of the ports this service OWNS (the callee side). Zones register at start-up (rule 2: shared code never imports a zone). */
@Injectable()
export class PortRegistry {
  private readonly h = new Map<string, PortHandler>();
  register(port: PortName, op: string, handler: PortHandler) { this.h.set(`${port}.${op}`, handler); }
  has(port: PortName, op: string) { return this.h.has(`${port}.${op}`); }
  get(port: PortName, op: string): PortHandler { const f = this.h.get(`${port}.${op}`); if (!f) throw new PortNotWiredError(port, op); return f; }
  wired() { return [...this.h.keys()].sort(); }
}
