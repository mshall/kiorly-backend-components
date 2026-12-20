import { guardCheckoutUrl, payRedirectAllowed, payRedirectHosts } from './pay-redirect-allowlist';
import * as assert from 'node:assert/strict';

const prod = (o: Record<string, string> = {}) => ({ NODE_ENV: "production", ...o }) as NodeJS.ProcessEnv;

test("production: only the listed hosts and the configured pay hosts; https only; no credentials in the URL", () => {
  const env = prod({ PAY_REDIRECT_HOSTS: "accept.psp.example, *.pay.example", PUBLIC_BASE_URL: "https://api.kiorex.example" });
  assert.deepEqual(payRedirectHosts(env), ["accept.psp.example", "*.pay.example", "api.kiorex.example"]);
  assert.equal(payRedirectAllowed("https://accept.psp.example/checkout?id=1", env), true);
  assert.equal(payRedirectAllowed("https://eu.pay.example/x", env), true);
  assert.equal(payRedirectAllowed("https://pay.example/x", env), false, "the wildcard needs a subdomain");
  assert.equal(payRedirectAllowed("https://api.kiorex.example/checkout/abc", env), true);
  assert.equal(payRedirectAllowed("https://evil.example/checkout", env), false);
  assert.equal(payRedirectAllowed("https://accept.psp.example.evil.example/", env), false);
  assert.equal(payRedirectAllowed("http://accept.psp.example/", env), false, "https only");
  assert.equal(payRedirectAllowed("https://user:pw@accept.psp.example/", env), false);
  assert.equal(payRedirectAllowed("javascript:alert(1)", env), false);
  assert.equal(payRedirectAllowed("https://localhost/x", prod()), false, "no list, production: nothing passes");
});

test("outside production: no list means any https host or localhost (mock gateways); a list is enforced except for localhost", () => {
  assert.equal(payRedirectAllowed("https://anything.example/x", {} as NodeJS.ProcessEnv), true);
  assert.equal(payRedirectAllowed("http://localhost:4000/pay", {} as NodeJS.ProcessEnv), true);
  assert.equal(payRedirectAllowed("http://example.com/pay", {} as NodeJS.ProcessEnv), false);
  const env = { PAY_REDIRECT_HOSTS: "accept.psp.example" } as NodeJS.ProcessEnv;
  assert.equal(payRedirectAllowed("https://other.example/x", env), false);
  assert.equal(payRedirectAllowed("http://127.0.0.1:4000/x", env), true);
});

test("guard: an allowed URL is returned unchanged; a refused one gives null and a warning with the host only", () => {
  const seen: string[] = [];
  assert.equal(guardCheckoutUrl("https://evil.example/c?token=secret", "test", prod(), (m) => seen.push(m)), null);
  assert.match(seen[0]!, /evil\.example/); assert.doesNotMatch(seen[0]!, /secret/);
  assert.equal(guardCheckoutUrl("https://ok.example/c", "test", prod({ PAY_REDIRECT_HOSTS: "ok.example" })), "https://ok.example/c");
  assert.equal(guardCheckoutUrl(null, "test"), null);
});
