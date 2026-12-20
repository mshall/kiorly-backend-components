import { createConnection } from 'node:net';
import { ClamAvMalwareScanner } from './control-center-cms-dam-malware';

/** Public EICAR antivirus test string (harmless by design — fixture only). */
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

function clamdUp(port = 3310): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(500);
    socket.on('connect', () => done(true));
    socket.on('timeout', () => done(false));
    socket.on('error', () => done(false));
  });
}

describe('R11-03 live loopback clamd', () => {
  it('scans a benign buffer clean and the EICAR fixture infected when clamd is listening', async () => {
    if (!(await clamdUp())) {
      // CI runners without clamd still fail closed in the adapter unit tests. This case runs where the daemon is present.
      return;
    }
    const scanner = new ClamAvMalwareScanner({ host: '127.0.0.1', port: 3310, prefer: 'clamd', timeoutMs: 15_000 });
    const clean = await scanner.scan(Buffer.from('kiorly synthetic cms asset'));
    expect(clean.clean).toBe(true);
    expect(clean.engine).toBe('clamav-clamd');
    const infected = await scanner.scan(Buffer.from(EICAR));
    expect(infected.clean).toBe(false);
    expect(infected.engine).toBe('clamav-clamd');
    expect(String(infected.signature ?? '')).toMatch(/Eicar/i);
  });
});
