/**
 * Investor demo (Depth Master section 04): an isolated, resettable, in-memory journey over synthetic fixtures. It reads and writes no database table, calls no provider,
 * publishes no review and moves no money; "sends" are captured, never delivered. Mirrors the shared engine `demo-mode` DemoWorkspace (workspace platform/engines/demo-mode.ts).
 */
export const DEMO_LABEL = { ar: 'نسخة تجريبية ببيانات وهمية. لا رسائل ولا مدفوعات ولا تقييمات حقيقية.', en: 'Demo with synthetic data. No real messages, payments or reviews.' } as const;
export const STEPS = ['SEARCH', 'BOOK', 'REMINDER', 'VISIT', 'REVIEW', 'PAYMENT', 'FOLLOW_UP'] as const;
export type DemoStep = (typeof STEPS)[number];
export interface DemoState {
  tenantId: string; label: typeof DEMO_LABEL; synthetic: true; resets: number;
  done: DemoStep[]; next: DemoStep | null;
  patient: { id: string; name: string }; provider: { id: string; name: string; specialty: string };
  appointment: { id: string; slot: string; status: 'NONE' | 'BOOKED' | 'COMPLETED' } ;
  captured: { step: DemoStep; channel: string; body: string; delivered: false }[];
  review: { text: string; published: false } | null;
  payment: { amountMinor: number; currency: 'EGP'; status: 'NONE' | 'SIMULATED'; moved: false };
}
const fresh = (resets: number): DemoState => ({
  tenantId: 'demo-clinic-1', label: DEMO_LABEL, synthetic: true, resets, done: [], next: STEPS[0],
  patient: { id: 'demo-patient-1', name: 'Demo Patient' }, provider: { id: 'demo-provider-1', name: 'Dr Demo', specialty: 'Internal medicine' },
  appointment: { id: 'demo-appt-1', slot: '2027-01-10T10:00:00+02:00', status: 'NONE' },
  captured: [], review: null, payment: { amountMinor: 50_000, currency: 'EGP', status: 'NONE', moved: false },
});
export class DemoJourney {
  private s = fresh(0);
  state(): DemoState { return structuredClone(this.s); }
  advance(): DemoState {
    const step = this.s.next; if (!step) return this.state();
    const cap = (channel: string, body: string) => this.s.captured.push({ step, channel, body, delivered: false });
    if (step === 'BOOK') { this.s.appointment.status = 'BOOKED'; cap('SMS', 'Your demo appointment is booked.'); }
    if (step === 'REMINDER') cap('WHATSAPP', 'Demo reminder: appointment tomorrow.');
    if (step === 'VISIT') this.s.appointment.status = 'COMPLETED';
    if (step === 'REVIEW') this.s.review = { text: 'Demo review text (never published).', published: false };
    if (step === 'PAYMENT') this.s.payment.status = 'SIMULATED';
    if (step === 'FOLLOW_UP') cap('EMAIL', 'Demo follow-up: how are you feeling?');
    this.s.done.push(step); this.s.next = STEPS[this.s.done.length] ?? null;
    return this.state();
  }
  reset(): DemoState { this.s = fresh(this.s.resets + 1); return this.state(); }
}
/** Routes exist only in INVESTOR_DEMO. Any other value, including unset, answers 404. */
export const demoRoutesEnabled = (raw: string | undefined = process.env.KIORLY_DEPLOYMENT_MODE): boolean => (raw ?? '').trim().toUpperCase().replace(/[- ]/g, '_') === 'INVESTOR_DEMO';
